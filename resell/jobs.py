"""Background job runner for order fulfillment with safety guards and crash resilience."""

from __future__ import annotations

import asyncio
import logging
import os
from datetime import datetime, timedelta
from decimal import Decimal
from typing import Any, Protocol, runtime_checkable

from resell.adapters.delivery_base import DeliveryAdapter
from resell.adapters.payment_base import PaymentAdapter
from resell.adapters.payment_electrum import ElectrumRPCError, PaymentBroadcastError
from resell.adapters.supplier_base import SupplierAdapter
from resell.alerts import DiscordAlerts
from resell.clock import Clock, RealClock
from resell.config import MappingConfig, Settings, VariantMapping
from resell.guards import GuardBreachError, validate_guards
from resell.killswitch import is_killswitch_active
from resell.models import CreatePurchaseInput, Order
from resell.orders import OrdersRepo
from resell.states import InvalidStateTransitionError, OrderState

logger = logging.getLogger(__name__)

# Buyer-facing completion message for service-mode deliveries (e.g. boosts)
# where the supplier confirms completion without returning deliverable items.
SERVICE_COMPLETION_MESSAGE = (
    "Your order has been completed successfully. "
    "The service you purchased has been processed. "
    "If you need any help, please contact support with your invoice ID."
)


@runtime_checkable
class JobRunnerProtocol(Protocol):
    """Protocol for submitting orders to background worker."""

    def submit(self, order_id: int) -> None:
        """Enqueue an order ID for background processing."""
        ...


class StubJobRunner:
    """In-memory stub job runner for webhook intake in Stage 3."""

    def __init__(self) -> None:
        self.submitted_order_ids: list[int] = []

    def submit(self, order_id: int) -> None:
        self.submitted_order_ids.append(order_id)

    async def start(self) -> None:
        pass

    async def stop(self) -> None:
        pass

    async def resume(self) -> list[Order]:
        return []


class JobRunner:
    """Core asynchronous job engine executing order fulfillment against adapters."""

    def __init__(
        self,
        repo: OrdersRepo,
        supplier: SupplierAdapter,
        payment: PaymentAdapter,
        delivery: DeliveryAdapter,
        mapping: MappingConfig,
        settings: Settings,
        clock: Clock | None = None,
        alerts: DiscordAlerts | None = None,
        poll_interval_seconds: float = 0.5,
    ) -> None:
        self.repo = repo
        self.supplier = supplier
        self.payment = payment
        self.delivery = delivery
        self.mapping = mapping
        self.settings = settings
        self.clock = clock or RealClock()
        self.alerts = alerts or DiscordAlerts(settings)
        self.poll_interval_seconds = poll_interval_seconds

        # Global serialization lock: only ONE Litecoin payment broadcasted at a time
        self._payment_lock = asyncio.Lock()

        # In-flight task tracking: order_id -> asyncio.Task
        self._tasks: dict[int, asyncio.Task[None]] = {}

    def submit(self, order_id: int) -> None:
        """Enqueue order for execution; dedupes if already active."""
        existing = self._tasks.get(order_id)
        if existing and not existing.done():
            logger.info("Order %d already active in runner; skipping duplicate submit.", order_id)
            return

        task = asyncio.create_task(self._process_order(order_id))
        self._tasks[order_id] = task

    async def resume(self) -> list[Order]:
        """Resume all unfinished orders from the database on startup."""
        unresumed = self.repo.orders_to_resume() or []
        logger.info("Resuming %d non-terminal orders on startup.", len(unresumed))
        for order in unresumed:
            self.submit(order.id)
        return unresumed

    async def process_all_pending(self, timeout_seconds: float = 10.0) -> None:
        """Wait for all currently active tasks to complete (for tests/CLI)."""
        deadline = asyncio.get_event_loop().time() + timeout_seconds
        while True:
            active = [t for t in self._tasks.values() if not t.done()]
            if not active:
                break
            remaining = deadline - asyncio.get_event_loop().time()
            if remaining <= 0:
                break
            await asyncio.sleep(self.poll_interval_seconds)

    def _safe_transition(
        self,
        order_id: int,
        target_state: OrderState,
        reason: str | None = None,
        metadata: dict[str, Any] | None = None,
    ) -> Order | None:
        """Safely transition order state, aborting if already terminal or fail-safe."""
        current = self.repo.get_order(order_id)
        if not current:
            return None

        # Terminal and fail-safe states cannot be moved back to DELAYED or REFUND_NEEDED
        terminal_states = {
            OrderState.REFUND_NEEDED,
            OrderState.REFUNDED,
            OrderState.DELIVERED,
        }
        if current.state in terminal_states:
            if current.state == target_state:
                return current
            logger.info(
                "Order %d already in %s; ignoring transition to %s.",
                order_id,
                current.state,
                target_state,
            )
            return None

        try:
            return self.repo.transition(
                order_id,
                target_state,
                reason=reason,
                metadata=metadata,
            )
        except InvalidStateTransitionError as exc:
            logger.warning(
                "Ignoring illegal transition for order %d: %s",
                order_id,
                exc,
            )
            return None

    async def _fail_order(
        self,
        order_id: int,
        *,
        title: str,
        message: str,
        reason: str,
        action: str | None = None,
        send_alert: bool = True,
    ) -> None:
        """Alert (once) and fail an order closed to REFUND_NEEDED."""
        if send_alert and self.alerts is not None:
            try:
                await self.alerts.send_alert(
                    title=title,
                    message=message,
                    is_critical=True,
                    action=action,
                )
            except Exception as alert_err:
                logger.warning("Failed to send failure alert for order %d: %s", order_id, alert_err)

        curr = self.repo.get_order(order_id)
        if curr and curr.state not in (
            OrderState.REFUND_NEEDED,
            OrderState.REFUNDED,
            OrderState.DELIVERED,
        ):
            self._safe_transition(order_id, OrderState.REFUND_NEEDED, reason=reason)

    async def _create_supplier_checkout(
        self, order: Order, variant_map: VariantMapping
    ) -> Order | None:
        """Create the supplier checkout, persist the purchase, and transition the order."""
        supplier_email = getattr(
            self.settings, "SUPPLIER_EMAIL", "supplier_orders@example.com"
        )
        # Raises ValueError before any checkout/payment when a mapped
        # custom-field answer is missing (fail closed via the caller).
        translated_fields = variant_map.translate_custom_fields(order.custom_fields)
        checkout_ref = await self.supplier.create_checkout(
            domain=variant_map.supplier_domain,
            product_slug=variant_map.supplier_product_slug,
            variant_id=variant_map.supplier_variant_id,
            quantity=order.quantity,
            email=supplier_email,
            custom_fields=translated_fields or None,
        )
        logger.info(
            "Order %d checkout created: %s (%d sats)",
            order.id,
            checkout_ref.supplier_checkout_id,
            checkout_ref.ltc_amount_sats,
        )
        self.repo.create_purchase(
            CreatePurchaseInput(
                order_id=order.id,
                supplier_domain=variant_map.supplier_domain,
                supplier_product_slug=variant_map.supplier_product_slug,
                supplier_variant_id=variant_map.supplier_variant_id,
                supplier_checkout_id=checkout_ref.supplier_checkout_id,
                ltc_address=checkout_ref.ltc_address,
                ltc_amount_sats=checkout_ref.ltc_amount_sats,
            )
        )
        return self._safe_transition(
            order.id,
            OrderState.CHECKOUT_CREATED,
            reason="Supplier checkout created",
            metadata={"checkout_id": checkout_ref.supplier_checkout_id},
        )

    @staticmethod
    def _items_ready(items: list[str] | None, quantity: int, is_service: bool) -> bool:
        """True when fetched items are real deliverables, not pending placeholders.

        Some suppliers flip the invoice to "completed" while dynamic delivery
        is still pending (e.g. boosts processing for 1-2 minutes); their
        deliverable appears only after a short delay.
        """
        real = []
        for item in items or []:
            text = str(item).strip().lower()
            if not text or text in ("pending", "loading...", "processing"):
                continue
            if "being delivered" in text and len(text) < 80:
                continue
            real.append(item)
        if is_service:
            return len(real) > 0
        return len(real) >= quantity

    async def _fetch_items_with_retry(
        self,
        variant_map: VariantMapping,
        checkout_id: str,
        order: Order,
    ) -> list[str]:
        """Fetch deliverables, retrying briefly while the supplier is pending."""
        is_service = getattr(variant_map, "delivery_mode", "items") == "service"
        delay = min(5.0, max(0.05, self.poll_interval_seconds * 10))
        last_exc: Exception | None = None
        items: list[str] = []
        for attempt in range(24):
            try:
                items = await self.supplier.fetch_items(
                    domain=variant_map.supplier_domain,
                    checkout_id=checkout_id,
                )
                last_exc = None
            except Exception as exc:
                last_exc = exc
                items = []
                logger.warning(
                    "Fetch attempt %d failed for order %d: %s", attempt + 1, order.id, exc
                )
            if self._items_ready(items, order.quantity, is_service):
                return items
            if attempt < 23:
                await asyncio.sleep(delay)
        if last_exc is not None and not items:
            raise last_exc
        return items or []

    async def _process_order(self, order_id: int) -> None:
        """Execute the order state progression with fail-closed semantics."""
        if is_killswitch_active(self.settings):
            logger.warning(
                "[JOB-RUNNER] Killswitch active; pausing execution for order %d.",
                order_id,
            )
            return

        terminal_states = {
            OrderState.REFUND_NEEDED,
            OrderState.REFUNDED,
            OrderState.DELIVERED,
        }
        order = self.repo.get_order(order_id)
        allow_money = os.getenv("ALLOW_MONEY_TESTS")
        logger.info(
            "[JOB-RUNNER] _process_order starting: order_id=%d, state=%s, ALLOW_MONEY_TESTS=%r",
            order_id,
            order.state.value if order else None,
            allow_money,
        )
        if not order:
            logger.info("[JOB-RUNNER] Order %d not found in database; exiting early.", order_id)
            return

        if order.state in terminal_states:
            logger.info(
                "[JOB-RUNNER] Order %d is in terminal/fail-safe state '%s'; skipping processing.",
                order_id,
                order.state.value,
            )
            return

        supplier_cost_usd: Decimal | None = None
        low_balance_alerted = False

        try:
            # 1. Look up variant mapping
            variant_map = self.mapping.get_variant(order.variant_id)
            if not variant_map or not variant_map.enabled:
                logger.error(
                    "[JOB-RUNNER] Order %d variant %d unmapped or disabled; exiting early.",
                    order_id,
                    order.variant_id,
                )
                self._safe_transition(
                    order_id,
                    OrderState.REFUND_NEEDED,
                    reason=f"Unmapped variant_id={order.variant_id}",
                )
                return

            # 2. Step: RECEIVED -> CHECKOUT_CREATED
            if order.state == OrderState.RECEIVED:
                existing_purchase = self.repo.get_purchase(order_id)
                if existing_purchase is not None:
                    # Crash between create_purchase() and the state transition:
                    # reuse the persisted checkout instead of creating a second one.
                    logger.info(
                        "[JOB-RUNNER] Order %d already has purchase %s; reusing checkout.",
                        order_id,
                        existing_purchase.supplier_checkout_id,
                    )
                    new_order = self._safe_transition(
                        order_id,
                        OrderState.CHECKOUT_CREATED,
                        reason="Supplier checkout already created (resume)",
                        metadata={"checkout_id": existing_purchase.supplier_checkout_id},
                    )
                    if not new_order:
                        return
                    order = new_order
                    existing_purchase = None
                else:
                    logger.info(
                        "[JOB-RUNNER] Order %d in RECEIVED state; creating supplier checkout...",
                        order_id,
                    )
                    created_order = await self._create_supplier_checkout(order, variant_map)
                    if not created_order:
                        return
                    order = created_order

            # 3. Step: CHECKOUT_CREATED -> PAID
            purchase = self.repo.get_purchase(order_id)
            if not purchase:
                raise RuntimeError(f"Order {order_id} has no purchase record.")

            if order.state == OrderState.CHECKOUT_CREATED:
                logger.info(
                    "[JOB-RUNNER] Order %d in CHECKOUT_CREATED state; validating safety guards...",
                    order_id,
                )
                # Run safety guards before payment
                wallet_bal = await self.payment.balance_sats()
                if wallet_bal < self.settings.MIN_WALLET_BALANCE_SATS and self.alerts is not None:
                    # Mark attempted before sending: the guard-breach handler must
                    # not send a second critical ping for the same root cause.
                    low_balance_alerted = True
                    try:
                        await self.alerts.send_low_balance_alert(
                            current_balance_sats=wallet_bal,
                            floor_sats=self.settings.MIN_WALLET_BALANCE_SATS,
                        )
                    except Exception as bal_err:
                        logger.warning("Failed to send low balance alert: %s", bal_err)

                # The mapping ceiling is a conservative guard value. The exact
                # variant price is only used for Discord reporting when found.
                supplier_cost_for_guard = variant_map.max_price_usd * order.quantity
                try:
                    supplier_variants = await self.supplier.list_variants(
                        domain=variant_map.supplier_domain,
                        product_slug=variant_map.supplier_product_slug,
                    )
                    matching = next(
                        (
                            v
                            for v in supplier_variants
                            if str(v.id).strip() == str(variant_map.supplier_variant_id).strip()
                        ),
                        None,
                    )
                    if matching is None and len(supplier_variants) == 1:
                        # A single-variant product has exactly one possible price;
                        # never guess among multiple variants.
                        matching = supplier_variants[0]
                    if matching is not None:
                        supplier_cost_usd = matching.price * order.quantity
                        supplier_cost_for_guard = supplier_cost_usd
                    else:
                        logger.warning(
                            "Supplier variant %r not found for order %d; using mapping ceiling "
                            "for guards and reporting cost as unknown.",
                            variant_map.supplier_variant_id,
                            order_id,
                        )
                except Exception as exc:
                    logger.warning("Could not fetch supplier variants for cost: %s", exc)

                min_margin = variant_map.min_margin_usd or self.settings.MARGIN_FLOOR_USD
                daily_cutoff = (self.clock.now() - timedelta(days=1)).isoformat()
                daily_spent_sats = self.repo.sum_paid_sats_since(daily_cutoff)
                validate_guards(
                    sale_price_usd=order.price_paid_usd,
                    supplier_cost_usd=supplier_cost_for_guard,
                    margin_floor_usd=min_margin,
                    wallet_balance_sats=wallet_bal,
                    required_sats=purchase.ltc_amount_sats or 0,
                    min_wallet_floor_sats=self.settings.MIN_WALLET_BALANCE_SATS,
                    daily_spent_sats=daily_spent_sats,
                    max_spend_per_order_sats=self.settings.MAX_SPEND_PER_ORDER_SATS,
                    max_spend_per_day_sats=self.settings.MAX_SPEND_PER_DAY_SATS,
                )

                # Acquire global payment lock to serialize Litecoin transactions
                async with self._payment_lock:
                    # Double-check if crash recovery already paid
                    fresh_purchase = self.repo.get_purchase(order_id)
                    if fresh_purchase and fresh_purchase.txid:
                        txid = fresh_purchase.txid
                        logger.info(
                            "[JOB-RUNNER] Order %d already paid with txid=%s (skipping broadcast)",
                            order_id,
                            txid,
                        )
                    else:
                        assert purchase.ltc_address and purchase.ltc_amount_sats
                        signed_tx_hex = (
                            fresh_purchase.signed_tx_hex
                            if fresh_purchase and fresh_purchase.signed_tx_hex
                            else purchase.signed_tx_hex
                        )
                        if signed_tx_hex:
                            # Crash after signing (possibly after broadcast): rebroadcast
                            # the identical raw transaction, never sign a second one.
                            logger.info(
                                "[JOB-RUNNER] Order %d rebroadcasting persisted signed tx "
                                "(ALLOW_MONEY_TESTS=%r)",
                                order.id,
                                allow_money,
                            )
                            txid = await self.payment.broadcast_payment(signed_tx_hex)
                        else:
                            logger.info(
                                "[JOB-RUNNER] Signing payment: order_id=%d, sats=%d, "
                                "ALLOW_MONEY_TESTS=%r",
                                order.id,
                                purchase.ltc_amount_sats,
                                allow_money,
                            )
                            prepared = await self.payment.create_payment(
                                address=purchase.ltc_address,
                                amount_sats=purchase.ltc_amount_sats,
                                order_id=order.id,
                            )
                            if not prepared.raw_tx_hex or not prepared.raw_tx_hex.strip():
                                raise RuntimeError(
                                    f"Order {order_id} payment signing returned empty raw tx"
                                )
                            # Persist BEFORE broadcast so a crash can never double-pay.
                            self.repo.update_purchase(
                                order.id, signed_tx_hex=prepared.raw_tx_hex.strip()
                            )
                            txid = await self.payment.broadcast_payment(
                                prepared.raw_tx_hex.strip()
                            )
                            if (
                                prepared.txid
                                and isinstance(txid, str)
                                and txid.strip().lower() != prepared.txid.strip().lower()
                            ):
                                logger.warning(
                                    "Order %d broadcast txid %r differs from signed txid %r; "
                                    "trusting the broadcast result.",
                                    order_id,
                                    txid,
                                    prepared.txid,
                                )
                        logger.info(
                            "[JOB-RUNNER] Payment broadcast returned txid: %r",
                            txid,
                        )
                        # Strictly verify txid is a valid, non-empty string
                        if not txid or not isinstance(txid, str) or not txid.strip():
                            raise RuntimeError(
                                f"Order {order_id} payment returned empty txid (got {txid!r})"
                            )
                        clean_txid = txid.strip()
                        self.repo.update_purchase(order.id, txid=clean_txid)
                        txid = clean_txid
                        if self.alerts is not None:
                            fresh_p = self.repo.get_purchase(order.id)
                            if fresh_p:
                                try:
                                    await self.alerts.send_supplier_purchase(order, fresh_p)
                                except Exception as alert_err:
                                    logger.warning(
                                        "Failed to send supplier purchase alert: %s",
                                        alert_err,
                                    )

                # Only transition to PAID if txid is a valid, non-empty string
                if not txid or not isinstance(txid, str) or not txid.strip():
                    raise RuntimeError(
                        f"Order {order_id} invalid txid={txid!r}; aborting transition to PAID."
                    )

                new_order = self._safe_transition(
                    order_id,
                    OrderState.PAID,
                    reason="Litecoin payment broadcasted",
                    metadata={"txid": txid},
                )
                if not new_order:
                    logger.info(
                        "[JOB-RUNNER] Order %d failed transition to PAID; exiting early.",
                        order_id,
                    )
                    return
                order = new_order

            # 4. Step: PAID / DELAYED -> Wait for confirmation
            assert purchase.supplier_checkout_id is not None
            created_dt = datetime.fromisoformat(purchase.created_at)

            while True:
                # Check DB state at start of each poll iteration
                current_order = self.repo.get_order(order_id)
                if not current_order or current_order.state in terminal_states:
                    logger.info(
                        "Order %d in terminal/fail-safe state %s; stopping polling.",
                        order_id,
                        current_order.state if current_order else "None",
                    )
                    return

                try:
                    status = await self.supplier.get_status(
                        domain=variant_map.supplier_domain,
                        checkout_id=purchase.supplier_checkout_id,
                    )
                except Exception as exc:
                    logger.warning(
                        "Error querying supplier status for order %d: %s",
                        order_id,
                        exc,
                    )
                    status = "pending"

                if status == "completed":
                    break

                if status and status.lower() in ("cancelled", "canceled", "failed", "expired"):
                    logger.error(
                        "Order %d supplier checkout ended with status %r; refund needed.",
                        order_id,
                        status,
                    )
                    self._safe_transition(
                        order_id,
                        OrderState.REFUND_NEEDED,
                        reason=f"Supplier checkout {status}",
                    )
                    return

                # Re-check state before evaluating timeouts
                current_order = self.repo.get_order(order_id)
                if not current_order or current_order.state in terminal_states:
                    logger.info(
                        "[JOB-RUNNER] Order %d entered %s; exiting polling loop.",
                        order_id,
                        current_order.state.value if current_order else "None",
                    )
                    return

                # Evaluate timeouts using clock (per-variant overrides win)
                elapsed = (self.clock.now() - created_dt).total_seconds()
                giveup_threshold = (
                    variant_map.giveup_seconds
                    if variant_map.giveup_seconds is not None
                    else self.settings.GIVEUP_THRESHOLD_SECONDS
                )
                delayed_threshold = (
                    variant_map.delayed_seconds
                    if variant_map.delayed_seconds is not None
                    else self.settings.DELAYED_THRESHOLD_SECONDS
                )

                if elapsed > giveup_threshold:
                    logger.error(
                        "Order %d exceeded give-up threshold (%.1fs).",
                        order_id,
                        elapsed,
                    )
                    self._safe_transition(
                        order_id,
                        OrderState.REFUND_NEEDED,
                        reason=f"Confirmation giveup threshold exceeded ({elapsed:.1f}s)",
                    )
                    return

                is_delayed = elapsed > delayed_threshold
                if is_delayed and current_order.state != OrderState.DELAYED:
                    # Abort delayed timer if order entered refund_needed or refunded
                    fresh_order = self.repo.get_order(order_id)
                    if not fresh_order or fresh_order.state in (
                        OrderState.REFUND_NEEDED,
                        OrderState.REFUNDED,
                        OrderState.DELIVERED,
                    ):
                        logger.info(
                            "Order %d already terminal (%s); aborting DELAYED timer.",
                            order_id,
                            fresh_order.state if fresh_order else "None",
                        )
                        return

                    logger.warning("Order %d confirmation delayed (%.1fs).", order_id, elapsed)
                    new_order = self._safe_transition(
                        order_id,
                        OrderState.DELAYED,
                        reason=f"Delayed past {delayed_threshold}s",
                    )
                    if new_order:
                        order = new_order
                        await self.delivery.notify_delayed(order)
                    else:
                        return

                await asyncio.sleep(self.poll_interval_seconds)

            # 5. Step: Fetch items
            current_order = self.repo.get_order(order_id)
            if not current_order or current_order.state in terminal_states:
                logger.info(
                    "[JOB-RUNNER] Order %d entered %s before fetch_items; exiting.",
                    order_id,
                    current_order.state.value if current_order else "None",
                )
                return

            is_service = getattr(variant_map, "delivery_mode", "items") == "service"
            items = await self._fetch_items_with_retry(
                variant_map,
                purchase.supplier_checkout_id,
                order,
            )
            item_cnt = len(items) if items else 0
            logger.info("Order %d fetched %d item(s) from supplier.", order_id, item_cnt)

            # Service-mode suppliers (e.g. boosts) perform work instead of
            # returning `quantity` item strings: their confirmation text (or
            # an empty completion) is the deliverable, never a false refund.
            if is_service:
                delivered_items = list(items) if items else [SERVICE_COMPLETION_MESSAGE]
            else:
                # Validate deliverables
                if not items or len(items) < order.quantity:
                    count = len(items) if items else 0
                    logger.error(
                        "Order %d incomplete items: received %d, expected %d",
                        order_id,
                        count,
                        order.quantity,
                    )
                    await self._fail_order(
                        order_id,
                        title=f"Incomplete Delivery on Order #{order_id}",
                        message=(
                            f"Supplier delivered {count}/{order.quantity} item(s) "
                            f"for invoice #{order.invoice_id} on "
                            f"{variant_map.supplier_domain}. The supplier's delivery "
                            "format may have changed (e.g. file downloads), or the "
                            "delivery is still pending at the supplier."
                        ),
                        reason=f"Incomplete supplier delivery ({count}/{order.quantity})",
                        action=(
                            "Check the supplier order page manually: if the item was "
                            "delivered there, deliver it to the buyer from the SellAuth "
                            "dashboard; otherwise refund the buyer."
                        ),
                    )
                    return
                delivered_items = items

            self.repo.update_purchase(order.id, items_delivered=items)
            new_order = self._safe_transition(
                order_id,
                OrderState.FETCHED,
                reason="Supplier delivered items",
                metadata={"count": len(delivered_items)},
            )
            if not new_order:
                logger.info(
                    "[JOB-RUNNER] Order %d failed transition to FETCHED; exiting.",
                    order_id,
                )
                return
            order = new_order

            # 6. Step: Deliver to customer
            current_order = self.repo.get_order(order_id)
            if not current_order or current_order.state in terminal_states:
                logger.info(
                    "[JOB-RUNNER] Order %d entered %s before delivery; exiting.",
                    order_id,
                    current_order.state.value if current_order else "None",
                )
                return

            logger.info(
                "Order %d delivering to invoice #%d...",
                order_id,
                order.invoice_id,
            )
            await self.delivery.deliver(order, delivered_items)
            self._safe_transition(
                order_id,
                OrderState.DELIVERED,
                reason="Items delivered to SellAuth invoice",
            )
            logger.info("Order %d delivered successfully.", order_id)

            # Send delivery & profit notification to DISCORD_WEBHOOK_DELIVERED
            if self.alerts is not None:
                try:
                    elapsed = (self.clock.now() - created_dt).total_seconds()
                    profit = (
                        order.price_paid_usd - supplier_cost_usd
                        if supplier_cost_usd is not None
                        else None
                    )
                    await self.alerts.send_order_delivered(
                        order=order,
                        items=delivered_items,
                        elapsed_seconds=elapsed,
                        profit_usd=profit,
                        supplier_cost_usd=supplier_cost_usd,
                    )
                except Exception as alert_err:
                    logger.warning("Failed to send order delivered alert: %s", alert_err)

        except GuardBreachError as exc:
            logger.error("Order %d failed guard checks: %s", order_id, exc)
            # A low-balance alert already explains an insufficient-balance breach;
            # sending a second critical ping for the same root cause is pure spam.
            await self._fail_order(
                order_id,
                title=f"Guard Breach on Order #{order_id}",
                message=str(exc),
                reason=str(exc),
                action=(
                    "Check the wallet balance and spend caps in .env, then refund "
                    "the buyer if the order cannot be fulfilled."
                ),
                send_alert=not low_balance_alerted,
            )
        except (ElectrumRPCError, PaymentBroadcastError) as exc:
            err_msg = str(exc)
            if "dust outputs" in err_msg.lower():
                logger.error(
                    "Order %d payment failed due to dust outputs: %s",
                    order_id,
                    err_msg,
                )
                await self._fail_order(
                    order_id,
                    title=f"Dust Outputs Error on Order #{order_id}",
                    message=(
                        f"Litecoin transaction could not be broadcast due to dust outputs: "
                        f"{err_msg}\n"
                        "Wallet may need UTXO consolidation."
                    ),
                    reason=(
                        "Payment failed due to dust outputs "
                        "(wallet requires UTXO consolidation)"
                    ),
                    action="Consolidate the Electrum-LTC wallet UTXOs, then refund the buyer.",
                )
            else:
                logger.error("Order %d Electrum payment error: %s", order_id, exc)
                await self._fail_order(
                    order_id,
                    title=f"Payment Error on Order #{order_id}",
                    message=str(exc),
                    reason=f"Payment error: {exc}",
                    action="Check the Electrum-LTC daemon, then refund the buyer if needed.",
                )
        except Exception as exc:
            err_msg = str(exc)
            if "dust outputs" in err_msg.lower():
                logger.error("Order %d failed due to dust outputs: %s", order_id, err_msg)
                await self._fail_order(
                    order_id,
                    title=f"Dust Outputs Error on Order #{order_id}",
                    message=(
                        f"Litecoin transaction could not be broadcast due to dust outputs: "
                        f"{err_msg}\n"
                        "Wallet may need UTXO consolidation."
                    ),
                    reason=(
                        "Payment failed due to dust outputs "
                        "(wallet requires UTXO consolidation)"
                    ),
                    action="Consolidate the Electrum-LTC wallet UTXOs, then refund the buyer.",
                )
                return

            logger.exception("Order %d unhandled exception in runner: %s", order_id, exc)
            await self._fail_order(
                order_id,
                title=f"Processing Error on Order #{order_id}",
                message=str(exc) or exc.__class__.__name__,
                reason=f"Unhandled exception: {exc}",
                action="Check the service logs for this order, then refund the buyer if needed.",
            )
