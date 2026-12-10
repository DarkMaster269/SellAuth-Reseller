"""Discord webhook alerting and monitoring system per Stage 10.

Design constraints:
- Minimalist, professional dashboard look with a clear title/description/field hierarchy.
- STRICTLY ASCII ONLY: NO emojis, NO Unicode symbols.
- One embed per event, with lifecycle notices sent at most once per process.
- Never send anything while a pytest test is running unless an explicit mock client is injected.
"""

from __future__ import annotations

import datetime
import logging
import os
import re
from decimal import Decimal
from typing import TYPE_CHECKING, Any

import httpx
from pydantic import SecretStr

from resell import __version__
from resell.logging_setup import redact_text

if TYPE_CHECKING:
    from resell.config import Settings
    from resell.models import Order, Purchase

logger = logging.getLogger(__name__)

# Discord embed color constants (clean professional hex palette)
COLOR_SYSTEM = 0x5865F2     # Indigo (System / Lifecycle)
COLOR_ORDER = 0x3B82F6      # Bright Blue (Orders)
COLOR_SUPPLIER = 0x8B5CF6   # Violet (Supplier / Crypto)
COLOR_DELIVERED = 0x10B981  # Emerald (Delivery & Profit)
COLOR_WARNING = 0xF59E0B    # Amber (Warnings & Thresholds)
COLOR_CRITICAL = 0xEF4444   # Red (Critical & Killswitch)

# Minimum cooldown between low balance alerts (12 hours)
LOW_BALANCE_COOLDOWN_SECONDS = 12 * 3600

# Discord hard limits (leave a little headroom for markdown/code fences)
_MAX_TITLE = 256
_MAX_DESCRIPTION = 4096
_MAX_FIELD_NAME = 256
_MAX_FIELD_VALUE = 1000
_MAX_FOOTER = 2048


def sanitize_ascii(text: str) -> str:
    """Strip any non-ASCII characters to guarantee strict ASCII output."""
    if not text:
        return ""
    # Filter strictly to printable ASCII (32-126) plus newline and tab
    clean = "".join(c for c in text if (32 <= ord(c) <= 126) or c in "\n\t")
    # Replace multiple consecutive spaces with a single space
    clean = re.sub(r"[ \t]+", " ", clean)
    return clean.strip()


def mask_item(item: str) -> str:
    """Mask delivered digital item tokens cleanly for Discord presentation."""
    s = str(item).strip()
    if len(s) <= 8:
        return f"{s[:2]}..." if len(s) > 2 else "..."
    return f"{s[:4]}...{s[-4:]}"


def format_money(value: Decimal | None, currency: str = "USD") -> str:
    """Format a Decimal as a stable, ASCII-only money string."""
    if value is None:
        return "n/a"
    sign = "-" if value < 0 else ""
    absolute = abs(value)
    code = (currency or "USD").upper()
    if code == "USD":
        return f"{sign}${absolute:.2f}"
    return f"{sign}{absolute:.2f} {code}"


def format_duration(seconds: float | None) -> str:
    """Format a duration as seconds or minutes/seconds without negative values."""
    if seconds is None:
        return "n/a"
    total = max(0.0, float(seconds))
    if total < 60:
        return f"{total:.1f}s"
    minutes = int(total // 60)
    remainder = int(total % 60)
    return f"{minutes}m {remainder}s"


def format_sats_and_ltc(sats: int | None) -> str:
    """Format satoshis into a compact sats/LTC pair."""
    if sats is None:
        return "n/a"
    ltc = Decimal(sats) / Decimal("100000000")
    return f"**{sats:,} sats**\n`{ltc:.8f} LTC`"


class DiscordAlerts:
    """Manages routing of structured Discord embed alerts to dedicated channels."""

    def __init__(
        self,
        settings: Settings,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        self.settings = settings
        self._custom_client = http_client

        # Channel webhook URLs
        self.webhook_orders = self._get_secret(settings.DISCORD_WEBHOOK_ORDERS) or self._get_secret(
            settings.ALERT_WEBHOOK_URL
        )
        self.webhook_supplier = self._get_secret(
            settings.DISCORD_WEBHOOK_SUPPLIER
        ) or self.webhook_orders
        self.webhook_delivered = self._get_secret(
            settings.DISCORD_WEBHOOK_DELIVERED
        ) or self.webhook_orders
        self.webhook_alerts = self._get_secret(
            settings.DISCORD_WEBHOOK_ALERTS
        ) or self.webhook_orders

        self.admin_role_id = settings.DISCORD_ADMIN_ROLE_ID

        # Cooldown tracking
        self._last_low_balance_alert_ts: float | None = None

        # Lifecycle idempotency: one notice per order per process.
        self._sent_lifecycle: set[str] = set()

    @staticmethod
    def _get_secret(field: SecretStr | str | None) -> str | None:
        """Extract string representation from SecretStr or str."""
        if field is None:
            return None
        val = field.get_secret_value() if isinstance(field, SecretStr) else str(field)
        val = val.strip()
        return val if val else None

    def _claim_lifecycle(self, key: str) -> bool:
        """Return True exactly once per key for the lifetime of this instance."""
        if key in self._sent_lifecycle:
            logger.debug("Suppressing duplicate lifecycle alert: %s", key)
            return False
        self._sent_lifecycle.add(key)
        return True

    async def _send_payload(self, webhook_url: str | None, payload: dict[str, Any]) -> bool:
        """Send formatted payload to Discord webhook asynchronously."""
        if not webhook_url:
            return False

        # Safety: never let the default test suite post into a live channel.
        # Tests that assert on payloads inject a mock http_client instead.
        if self._custom_client is None and os.getenv("PYTEST_CURRENT_TEST"):
            logger.warning("Discord webhook suppressed because a pytest test is running.")
            return False

        # If webhook is a dummy/fake URL, skip network call immediately
        lower_url = webhook_url.lower()
        if "fake" in lower_url or "example.com" in lower_url:
            logger.debug(
                "Discord webhook URL is a placeholder (%s); skipping HTTP call.",
                webhook_url,
            )
            return False

        headers = {"Content-Type": "application/json"}
        try:
            if self._custom_client is not None:
                resp = await self._custom_client.post(webhook_url, json=payload, headers=headers)
                return resp.status_code in (200, 204)

            async with httpx.AsyncClient(timeout=10.0) as client:
                resp = await client.post(webhook_url, json=payload, headers=headers)
                if resp.status_code not in (200, 204):
                    logger.warning(
                        "Discord webhook returned HTTP %d: %s",
                        resp.status_code,
                        resp.text,
                    )
                    return False
                return True
        except Exception as exc:
            logger.warning("Failed to send Discord webhook: %s", exc)
            return False

    def _build_embed(
        self,
        title: str,
        color: int,
        fields: list[tuple[str, str, bool]],
        description: str | None = None,
        footer: str = "ResellAuth Monitor",
        author: str | None = None,
    ) -> dict[str, Any]:
        """Construct a validated Discord embed with pure ASCII formatting."""
        embed: dict[str, Any] = {
            "title": sanitize_ascii(title)[:_MAX_TITLE],
            "color": color,
            "timestamp": datetime.datetime.now(datetime.UTC).isoformat(),
            "footer": {"text": sanitize_ascii(footer)[:_MAX_FOOTER]},
        }
        if author:
            embed["author"] = {"name": sanitize_ascii(author)[:_MAX_TITLE]}
        if description:
            embed["description"] = sanitize_ascii(redact_text(description))[:_MAX_DESCRIPTION]

        embed_fields = []
        for name, value, inline in fields:
            val_str = redact_text(str(value))
            embed_fields.append(
                {
                    "name": sanitize_ascii(name)[:_MAX_FIELD_NAME],
                    "value": sanitize_ascii(val_str)[:_MAX_FIELD_VALUE],
                    "inline": inline,
                }
            )
        embed["fields"] = embed_fields
        return embed

    async def send_order_received(
        self,
        order: Order,
        variant_name: str | None = None,
    ) -> bool:
        """Log incoming order event to DISCORD_WEBHOOK_ORDERS."""
        if not self._claim_lifecycle(f"received:{order.id}"):
            return False

        var_display = variant_name or f"Variant #{order.variant_id}"
        fields = [
            ("INVOICE", f"`#{order.invoice_id}`", True),
            ("ORDER", f"`#{order.id}`", True),
            ("VARIANT", var_display, True),
            ("QUANTITY", str(order.quantity), True),
            ("PAID (USD)", format_money(order.price_paid_usd), True),
            ("STATUS", "Checkout starting", True),
        ]
        embed = self._build_embed(
            title="Order Received",
            color=COLOR_ORDER,
            fields=fields,
            description="**Payment confirmed.** Creating the supplier checkout now.",
            author="RESELLAUTH // ORDERS",
            footer="ResellAuth | Order Pipeline",
        )
        return await self._send_payload(self.webhook_orders, {"embeds": [embed]})

    async def send_supplier_purchase(
        self,
        order: Order,
        purchase: Purchase,
    ) -> bool:
        """Log supplier purchase and payment broadcast to DISCORD_WEBHOOK_SUPPLIER."""
        if not self._claim_lifecycle(f"supplier:{order.id}"):
            return False

        txid_str = purchase.txid or "not broadcast"
        fields = [
            ("ORDER", f"`#{order.id}`", True),
            ("INVOICE", f"`#{order.invoice_id}`", True),
            ("SUPPLIER", purchase.supplier_domain, True),
            ("AMOUNT", format_sats_and_ltc(purchase.ltc_amount_sats), True),
            ("CHECKOUT", f"`{purchase.supplier_checkout_id or 'pending'}`", True),
            ("TRANSACTION", f"`{txid_str}`", False),
        ]
        embed = self._build_embed(
            title="Supplier Payment Sent",
            color=COLOR_SUPPLIER,
            fields=fields,
            description="**LTC payment broadcast.** Waiting for the supplier to confirm delivery.",
            author="RESELLAUTH // SUPPLIER",
            footer="ResellAuth | Supplier Pipeline",
        )
        return await self._send_payload(self.webhook_supplier, {"embeds": [embed]})

    async def send_order_delivered(
        self,
        order: Order,
        items: list[str],
        elapsed_seconds: float,
        profit_usd: Decimal | None,
        supplier_cost_usd: Decimal | None,
    ) -> bool:
        """Log successful customer delivery and profit to DISCORD_WEBHOOK_DELIVERED."""
        if not self._claim_lifecycle(f"delivered:{order.id}"):
            return False

        masked_items = [mask_item(it) for it in items]
        items_preview = ", ".join(masked_items) if masked_items else "None"
        margin = None
        if profit_usd is not None and order.price_paid_usd > 0:
            margin = (profit_usd / order.price_paid_usd) * Decimal("100")

        fields = [
            ("INVOICE", f"`#{order.invoice_id}`", True),
            ("ORDER", f"`#{order.id}`", True),
            ("TIME", format_duration(elapsed_seconds), True),
            ("CUSTOMER PAID", format_money(order.price_paid_usd), True),
            ("SUPPLIER COST", format_money(supplier_cost_usd), True),
            ("NET PROFIT", format_money(profit_usd), True),
            ("MARGIN", f"{margin:.1f}%" if margin is not None else "n/a", True),
            ("DELIVERED ITEMS", f"`{items_preview}`", False),
        ]
        color = COLOR_DELIVERED if (profit_usd is None or profit_usd >= 0) else COLOR_WARNING
        embed = self._build_embed(
            title="Order Delivered",
            color=color,
            fields=fields,
            description="**Delivery complete.** Items were pushed to the buyer's invoice.",
            author="RESELLAUTH // DELIVERY",
            footer="ResellAuth | Delivery Pipeline",
        )
        return await self._send_payload(self.webhook_delivered, {"embeds": [embed]})

    async def send_alert(
        self,
        title: str,
        message: str,
        error: Exception | str | None = None,
        is_critical: bool = False,
        action: str | None = None,
    ) -> bool:
        """Log system error, guard breach, or warning to DISCORD_WEBHOOK_ALERTS."""
        fields: list[tuple[str, str, bool]] = [
            ("SEVERITY", "CRITICAL" if is_critical else "WARNING", True),
        ]
        if action:
            fields.append(("ACTION", action, False))

        if error is not None:
            err_str = str(error).strip()
            # Do not repeat the same text twice when callers pass error=str(exc) and
            # also embed it in message. Discord should show one clean copy.
            if err_str and err_str not in message:
                fields.append(("ERROR", f"```{err_str[:900]}```", False))

        embed = self._build_embed(
            title=title,
            color=COLOR_CRITICAL if is_critical else COLOR_WARNING,
            fields=fields,
            description=message,
            author="RESELLAUTH // ALERTS",
            footer="ResellAuth | Alert Monitor",
        )
        payload: dict[str, Any] = {"embeds": [embed]}

        # If critical and admin role configured, ping the role
        if is_critical and self.admin_role_id:
            role_ping = f"<@&{self.admin_role_id.strip()}>"
            payload["content"] = role_ping

        return await self._send_payload(self.webhook_alerts, payload)

    async def send_low_balance_alert(
        self,
        current_balance_sats: int,
        floor_sats: int,
        now_ts: float | None = None,
    ) -> bool:
        """Send low wallet balance alert with 12-hour deduplication cooldown."""
        import time

        current_time = now_ts if now_ts is not None else time.time()
        if (
            self._last_low_balance_alert_ts is not None
            and (current_time - self._last_low_balance_alert_ts) < LOW_BALANCE_COOLDOWN_SECONDS
        ):
            logger.info("Low balance alert suppressed due to 12h cooldown.")
            return False

        self._last_low_balance_alert_ts = current_time
        deficit = max(0, floor_sats - current_balance_sats)
        fields = [
            ("CURRENT", format_sats_and_ltc(current_balance_sats), True),
            ("FLOOR", format_sats_and_ltc(floor_sats), True),
            ("DEFICIT", format_sats_and_ltc(deficit), True),
        ]
        embed = self._build_embed(
            title="Wallet Balance Low",
            color=COLOR_CRITICAL,
            fields=fields,
            description=(
                "**Purchases may fail closed.** Fund the Electrum-LTC wallet before the "
                "next paid order arrives."
            ),
            author="RESELLAUTH // ALERTS",
            footer="ResellAuth | Wallet Monitor",
        )
        payload: dict[str, Any] = {"embeds": [embed]}
        if self.admin_role_id:
            payload["content"] = f"<@&{self.admin_role_id.strip()}>"
        return await self._send_payload(self.webhook_alerts, payload)

    async def send_startup(self, variant_count: int) -> bool:
        """Send clean [SYSTEM STARTUP] embed on app boot to DISCORD_WEBHOOK_ORDERS."""
        fields = [
            ("STATUS", "Operational", True),
            ("VARIANTS", str(variant_count), True),
            (
                "SYNC",
                f"Every {self.settings.STOCK_SYNC_INTERVAL_MINUTES}m",
                True,
            ),
            ("VERSION", __version__, True),
        ]
        embed = self._build_embed(
            title="System Online",
            color=COLOR_SYSTEM,
            fields=fields,
            description="**Order pipeline and stock synchronization are running.**",
            author="RESELLAUTH // SYSTEM",
            footer="ResellAuth | System Monitor",
        )
        return await self._send_payload(self.webhook_orders, {"embeds": [embed]})

    async def send_shutdown(self) -> bool:
        """Send clean [SYSTEM SHUTDOWN] embed on app termination to DISCORD_WEBHOOK_ORDERS."""
        now_str = datetime.datetime.now(datetime.UTC).strftime("%Y-%m-%d %H:%M:%S UTC")
        fields = [
            ("STATUS", "Offline", True),
            ("TIME", now_str, True),
        ]
        embed = self._build_embed(
            title="System Offline",
            color=COLOR_SYSTEM,
            fields=fields,
            description="**Graceful shutdown completed.** In-flight jobs should resume on boot.",
            author="RESELLAUTH // SYSTEM",
            footer="ResellAuth | System Monitor",
        )
        return await self._send_payload(self.webhook_orders, {"embeds": [embed]})

    async def send_daily_report(
        self,
        total_orders: int,
        total_revenue_usd: Decimal,
        total_supplier_cost_usd: Decimal,
        total_profit_usd: Decimal,
    ) -> bool:
        """Send daily reconciliation summary embed to DISCORD_WEBHOOK_DELIVERED."""
        margin = None
        if total_revenue_usd > 0:
            margin = (total_profit_usd / total_revenue_usd) * Decimal("100")

        fields = [
            ("ORDERS", str(total_orders), True),
            ("REVENUE", format_money(total_revenue_usd), True),
            ("EST. COST", format_money(total_supplier_cost_usd), True),
            ("NET PROFIT", format_money(total_profit_usd), True),
            ("MARGIN", f"{margin:.1f}%" if margin is not None else "n/a", True),
        ]
        color = COLOR_DELIVERED if total_profit_usd >= 0 else COLOR_WARNING
        embed = self._build_embed(
            title="Daily Report",
            color=color,
            fields=fields,
            description=(
                "**Rolling 24-hour performance.** "
                "Cost is an estimate from the mapping ceiling."
            ),
            author="RESELLAUTH // REPORT",
            footer="ResellAuth | Daily Report",
        )
        return await self._send_payload(self.webhook_delivered, {"embeds": [embed]})
