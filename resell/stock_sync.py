"""Stock synchronization service reflecting supplier inventory to SellAuth store."""

from __future__ import annotations

import asyncio
import logging
import random
from decimal import Decimal
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from resell.adapters.store_client import SellAuthStoreClient
    from resell.adapters.supplier_base import SupplierAdapter
    from resell.alerts import DiscordAlerts
    from resell.config import MappingConfig, VariantMapping
    from resell.orders import OrdersRepo

logger = logging.getLogger(__name__)


def compute_target_stock(
    supplier_stock: int,
    safety_margin: int = 1,
    in_flight: int = 0,
) -> int:
    """Compute storefront stock: max(0, supplier_stock - safety_margin - in_flight).

    Supplier stock of exactly -1 is the SellAuth "unlimited" sentinel and is
    passed through as -1 (unlimited on our store too). Any other negative
    value is treated as garbage and clamped to 0.
    """
    if supplier_stock == -1:
        return -1
    effective_supplier = max(0, supplier_stock)
    margin = max(0, safety_margin)
    inflight = max(0, in_flight)
    return max(0, effective_supplier - margin - inflight)


class StockSynchronizer:
    """Synchronizes mapped product variant stock with supplier inventory."""

    def __init__(
        self,
        mapping: MappingConfig,
        store_client: SellAuthStoreClient,
        supplier: SupplierAdapter,
        orders_repo: OrdersRepo | None = None,
        alerts: DiscordAlerts | None = None,
        safety_margin: int = 1,
    ) -> None:
        self.mapping = mapping
        self.store_client = store_client
        self.supplier = supplier
        self.orders_repo = orders_repo
        self.alerts = alerts
        self.safety_margin = safety_margin
        self.consecutive_failures: dict[int, int] = {}

    async def _fetch_sale_price(
        self, product_id: int, variant_id: int
    ) -> Decimal | None:
        """Read our current sale price for a variant (None when unavailable)."""
        try:
            data = await self.store_client.get_product(product_id)
        except Exception as exc:
            logger.warning("Could not fetch sale price for variant %s: %s", variant_id, exc)
            return None
        if not isinstance(data, dict):
            return None
        variants = data.get("variants") or []
        for v in variants:
            if isinstance(v, dict) and str(v.get("id")) == str(variant_id):
                price = v.get("price")
                return Decimal(str(price)) if price is not None else None
        if len(variants) <= 1 and data.get("price") is not None:
            return Decimal(str(data["price"]))
        return None

    async def _apply_price_monitor(
        self,
        variant_map: VariantMapping,
        supplier_price: Decimal,
        target_stock: int,
    ) -> int:
        """Alert on supplier price changes; zero stock when margin is breached."""
        repo = self.orders_repo
        prev_price: Decimal | None = None
        if repo is not None:
            try:
                stored = repo.get_supplier_price(variant_map.our_variant_id)
                if isinstance(stored, Decimal):
                    prev_price = stored
            except Exception as exc:
                logger.warning("Could not read stored supplier price: %s", exc)

        price_changed = prev_price is not None and prev_price != supplier_price

        if repo is not None:
            try:
                repo.set_supplier_price(variant_map.our_variant_id, supplier_price)
            except Exception as exc:
                logger.warning("Could not store supplier price: %s", exc)

        sale_price = await self._fetch_sale_price(
            variant_map.our_product_id, variant_map.our_variant_id
        )
        margin_breached = False
        if sale_price is not None:
            margin_breached = (sale_price - supplier_price) < variant_map.min_margin_usd

        if self.alerts is not None and (price_changed or prev_price is None):
            if margin_breached:
                await self.alerts.send_alert(
                    title=f"Margin Breach: {variant_map.name}",
                    message=(
                        f"Supplier price ${supplier_price:.2f} vs your sale price "
                        f"${sale_price:.2f} breaks the ${variant_map.min_margin_usd:.2f} "
                        "minimum margin. Store stock has been set to 0."
                    ),
                    is_critical=True,
                    action=(
                        "Raise your sale price on SellAuth or switch supplier, "
                        "then run sync again."
                    ),
                )
            elif price_changed:
                increased = prev_price is not None and supplier_price > prev_price
                direction = "increased" if increased else "decreased"
                await self.alerts.send_alert(
                    title=f"Supplier Price {direction}: {variant_map.name}",
                    message=(
                        f"Supplier price changed from ${prev_price:.2f} to "
                        f"${supplier_price:.2f} for '{variant_map.name}'."
                        + (
                            f" Your sale price is ${sale_price:.2f}."
                            if sale_price is not None
                            else ""
                        )
                    ),
                    is_critical=direction == "increased",
                    action="Review your sale price on SellAuth.",
                )

        if margin_breached:
            logger.error(
                "Margin breach for variant %s: sale=%s supplier=%s min_margin=%s — stock 0",
                variant_map.our_variant_id,
                sale_price,
                supplier_price,
                variant_map.min_margin_usd,
            )
            return 0
        return target_stock

    async def sync_variant(self, variant_map: VariantMapping) -> int:
        """Sync a single mapped variant from supplier to store (fails closed to 0)."""
        logger.info(
            "Syncing variant: our_variant=%s -> supplier=%s/%s",
            variant_map.our_variant_id,
            variant_map.supplier_domain,
            variant_map.supplier_product_slug,
        )

        try:
            # One retry absorbs transient DNS/timeout flakes (seen live on
            # macboosts.cc) so a single blip doesn't zero a healthy variant.
            try:
                supplier_variants = await self.supplier.list_variants(
                    domain=variant_map.supplier_domain,
                    product_slug=variant_map.supplier_product_slug,
                )
            except Exception:
                await asyncio.sleep(1)
                supplier_variants = await self.supplier.list_variants(
                    domain=variant_map.supplier_domain,
                    product_slug=variant_map.supplier_product_slug,
                )

            matched_variant = None
            for v in supplier_variants:
                if (
                    str(v.id) == str(variant_map.supplier_variant_id)
                    or v.name.lower() == variant_map.name.lower()
                    or len(supplier_variants) == 1
                ):
                    matched_variant = v
                    break

            if matched_variant is None:
                raise ValueError(
                    f"Supplier variant '{variant_map.supplier_variant_id}' not found among "
                    f"{[v.id for v in supplier_variants]}"
                )

            in_flight = (
                self.orders_repo.count_in_flight(variant_map.our_variant_id)
                if self.orders_repo is not None
                else 0
            )

            target_stock = compute_target_stock(
                supplier_stock=matched_variant.stock,
                safety_margin=self.safety_margin,
                in_flight=in_flight,
            )

            # Price monitor: alert on supplier price changes vs last-known,
            # and fail stock closed when the margin no longer works.
            target_stock = await self._apply_price_monitor(
                variant_map, matched_variant.price, target_stock
            )

            await self.store_client.update_stock(
                product_id=variant_map.our_product_id,
                variant_id=variant_map.our_variant_id,
                stock=target_stock,
            )

            # Reset consecutive failures on success
            self.consecutive_failures[variant_map.our_variant_id] = 0

            logger.info(
                "Stock synced successfully: variant=%s, supplier_stock=%s, target_stock=%s",
                variant_map.our_variant_id,
                matched_variant.stock,
                target_stock,
            )
            return target_stock

        except Exception as exc:
            v_id = variant_map.our_variant_id
            fail_count = self.consecutive_failures.get(v_id, 0) + 1
            self.consecutive_failures[v_id] = fail_count

            logger.error(
                "Stock sync failed for variant %s (failure #%d): %s",
                v_id,
                fail_count,
                exc,
            )

            # Always fail closed to 0 on store
            try:
                await self.store_client.update_stock(
                    product_id=variant_map.our_product_id,
                    variant_id=variant_map.our_variant_id,
                    stock=0,
                )
            except Exception as zero_exc:
                logger.critical(
                    "Failed to set stock to 0 during fail-closed for variant %s: %s",
                    v_id,
                    zero_exc,
                )

            # Auto-disable broken products on 3 consecutive failures
            if fail_count >= 3:
                variant_map.enabled = False
                logger.critical(
                    "Variant %s failed 3 consecutive times. Automatically disabled.",
                    v_id,
                )
                if self.alerts is not None:
                    await self.alerts.send_alert(
                        title=f"Variant Disabled: {variant_map.name}",
                        message=(
                            f"Supplier scraping failed 3 consecutive times for variant "
                            f"'{variant_map.name}' (our_variant_id={v_id}). "
                            "Store stock was set to 0 and variant has been auto-disabled."
                        ),
                        error=str(exc),
                        is_critical=True,
                    )

            raise exc

    async def sync_all(self) -> dict[int, int]:
        """Sync stock for all enabled mapped variants without stopping on single failure."""
        results: dict[int, int] = {}
        for v in list(self.mapping.variants):
            if not v.enabled:
                continue
            try:
                stock = await self.sync_variant(v)
                results[v.our_variant_id] = stock
            except Exception as exc:
                logger.warning(
                    "Error syncing variant %s (skipping to next): %s",
                    v.our_variant_id,
                    exc,
                )
                results[v.our_variant_id] = 0
        return results

    async def run_loop(
        self,
        interval_minutes: float = 5.0,
        stop_event: asyncio.Event | None = None,
    ) -> None:
        """Run continuous stock sync loop with +/- 30s jitter."""
        logger.info(
            "Starting stock synchronization loop (base interval: %.1fm with +/- 30s jitter)",
            interval_minutes,
        )
        while stop_event is None or not stop_event.is_set():
            try:
                await self.sync_all()
            except Exception as exc:
                logger.error("Stock sync cycle encountered error: %s", exc)

            # Calculate next sleep duration with +/- 30s random jitter
            base_seconds = interval_minutes * 60.0
            jitter = random.uniform(-30.0, 30.0)
            sleep_duration = max(5.0, base_seconds + jitter)

            try:
                if stop_event is not None:
                    await asyncio.wait_for(stop_event.wait(), timeout=sleep_duration)
                    break
                else:
                    await asyncio.sleep(sleep_duration)
            except TimeoutError:
                continue
