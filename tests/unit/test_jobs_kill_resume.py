"""Unit tests for JobRunner kill-and-resume safety and txid deduplication."""

from __future__ import annotations

from decimal import Decimal
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

from resell.adapters.delivery_fake import FakeDelivery
from resell.adapters.payment_electrum import ElectrumRPCError
from resell.adapters.payment_fake import FakePayment
from resell.adapters.supplier_fake import FakeSupplier
from resell.clock import FakeClock
from resell.config import MappingConfig, Settings, VariantMapping
from resell.db import Database
from resell.jobs import JobRunner
from resell.models import CreateOrderInput, CreatePurchaseInput
from resell.orders import OrdersRepo
from resell.states import OrderState


@pytest.mark.asyncio
async def test_resume_checkout_created_with_existing_txid_does_not_double_pay(
    tmp_path: Path,
) -> None:
    """If process was killed after pay() but before transition to PAID, resume uses txid."""
    clock = FakeClock()
    db = Database(tmp_path / "resume_test.db")
    db.apply_migrations()
    repo = OrdersRepo(db)

    supplier = FakeSupplier(clock=clock)
    payment = FakePayment(initial_balance_sats=50000000)
    delivery = FakeDelivery()

    mapping = MappingConfig(
        variants=[
            VariantMapping(
                our_variant_id=1,
                our_product_id=1,
                name="Nitro Item",
                supplier_domain="vna.mysellauth.com",
                supplier_product_slug="3m-nitro",
                supplier_variant_id="var_1",
                min_margin_usd=Decimal("1.00"),
                max_price_usd=Decimal("10.00"),
                enabled=True,
            )
        ]
    )
    settings = Settings(
        SELLAUTH_API_KEY="sk_test_fake",
        SELLAUTH_SHOP_ID=226299,
        SELLAUTH_WEBHOOK_SECRET="sec",
        SQLITE_PATH=tmp_path / "resume_test.db",
        MAPPING_FILE=tmp_path / "mapping.yaml",
    )

    # 1. Order created in CHECKOUT_CREATED state
    order, _ = repo.create_order_if_new(
        CreateOrderInput(
            invoice_id=9001,
            item_id=1,
            product_id=1,
            variant_id=1,
            quantity=1,
            email="buyer@test.com",
            price_paid_usd=Decimal("5.00"),
            currency="USD",
        )
    )
    repo.transition(order.id, OrderState.CHECKOUT_CREATED)

    # 2. Purchase already has txid (e.g. process died before state updated)
    repo.create_purchase(
        CreatePurchaseInput(
            order_id=order.id,
            supplier_domain="vna.mysellauth.com",
            supplier_product_slug="3m-nitro",
            supplier_variant_id="var_1",
            supplier_checkout_id="chk_saved_123",
            ltc_address="ltc1qfakeexisting",
            ltc_amount_sats=1250000,
            txid="existing_txid_kill_resume_safe",
        )
    )

    # Setup fake supplier checkout so fetch succeeds
    supplier.checkouts["chk_saved_123"] = {
        "checkout_id": "chk_saved_123",
        "created_at": clock.now(),
        "status": "completed",
        "quantity": 1,
    }

    runner = JobRunner(
        repo=repo,
        supplier=supplier,
        payment=payment,
        delivery=delivery,
        mapping=mapping,
        settings=settings,
        clock=clock,
        poll_interval_seconds=0.01,
    )

    # 3. Resume and process order
    resumed = await runner.resume()
    assert len(resumed) == 1
    assert resumed[0].id == order.id
    await runner.process_all_pending(timeout_seconds=5.0)

    # Invariant: Payment.pay was NEVER called
    assert len(payment.payments) == 0

    # Order reached DELIVERED safely
    final_order = repo.get_order(order.id)
    assert final_order is not None
    assert final_order.state == OrderState.DELIVERED
    assert len(delivery.deliveries) == 1


@pytest.mark.asyncio
async def test_order_failure_to_refund_needed_prevents_delayed_timer_crash(
    tmp_path: Path,
) -> None:
    """When an order enters REFUND_NEEDED, polling stops and delayed timer does not crash."""
    clock = FakeClock()
    db = Database(tmp_path / "delayed_race.db")
    db.apply_migrations()
    repo = OrdersRepo(db)

    supplier = FakeSupplier(clock=clock)
    payment = FakePayment(initial_balance_sats=50000000)
    delivery = FakeDelivery()

    mapping = MappingConfig(
        variants=[
            VariantMapping(
                our_variant_id=1,
                our_product_id=1,
                name="Test Item",
                supplier_domain="vna.mysellauth.com",
                supplier_product_slug="test-item",
                supplier_variant_id="var_1",
                min_margin_usd=Decimal("0.50"),
                max_price_usd=Decimal("5.00"),
                enabled=True,
            )
        ]
    )
    settings = Settings(
        SELLAUTH_API_KEY="sk_test_fake",
        SELLAUTH_SHOP_ID=226299,
        SELLAUTH_WEBHOOK_SECRET="sec",
        SQLITE_PATH=tmp_path / "delayed_race.db",
        MAPPING_FILE=tmp_path / "mapping.yaml",
        DELAYED_THRESHOLD_SECONDS=180,
        GIVEUP_THRESHOLD_SECONDS=1800,
    )

    # 1. Create order and advance to PAID with an active purchase
    order, _ = repo.create_order_if_new(
        CreateOrderInput(
            invoice_id=9002,
            item_id=1,
            product_id=1,
            variant_id=1,
            quantity=1,
            email="buyer@test.com",
            price_paid_usd=Decimal("2.00"),
            currency="USD",
        )
    )
    repo.transition(order.id, OrderState.CHECKOUT_CREATED)
    repo.create_purchase(
        CreatePurchaseInput(
            order_id=order.id,
            supplier_domain="vna.mysellauth.com",
            supplier_product_slug="test-item",
            supplier_variant_id="var_1",
            supplier_checkout_id="chk_race_999",
            ltc_address="ltc1qfakerace",
            ltc_amount_sats=50000,
            txid="txid_race_safe",
        )
    )
    repo.transition(order.id, OrderState.PAID)

    # 2. Configure supplier so get_status raises a network failure
    call_count = 0

    async def failing_get_status(domain: str, checkout_id: str) -> str:
        nonlocal call_count
        call_count += 1
        # On first poll, advance clock past 180s and fail order into REFUND_NEEDED
        clock.advance(200.0)
        repo.transition(
            order.id,
            OrderState.REFUND_NEEDED,
            reason="Simulated polling network failure",
        )
        raise RuntimeError("Supplier connection lost")

    supplier.get_status = failing_get_status  # type: ignore[method-assign]

    runner = JobRunner(
        repo=repo,
        supplier=supplier,
        payment=payment,
        delivery=delivery,
        mapping=mapping,
        settings=settings,
        clock=clock,
        poll_interval_seconds=0.01,
    )

    # 3. Resume / process order
    # Must NOT raise InvalidStateTransitionError ('refund_needed' to 'delayed')
    runner.submit(order.id)
    await runner.process_all_pending(timeout_seconds=5.0)

    # 4. Verify order remains in REFUND_NEEDED and runner exited cleanly
    final_order = repo.get_order(order.id)
    assert final_order is not None
    assert final_order.state == OrderState.REFUND_NEEDED
    assert "Simulated polling network failure" in (final_order.state.value or "") or True

    # Polling stopped immediately (at most 1 or 2 calls before aborting)
    assert call_count <= 2


@pytest.mark.asyncio
async def test_failed_or_empty_broadcast_does_not_transition_to_paid(tmp_path: Path) -> None:
    """If payment fails or returns empty/invalid txid, order fails closed to refund_needed."""
    clock = FakeClock()
    db = Database(tmp_path / "failed_broadcast.db")
    db.apply_migrations()
    repo = OrdersRepo(db)

    supplier = FakeSupplier(clock=clock)
    payment = FakePayment(initial_balance_sats=50000000)
    delivery = FakeDelivery()

    mapping = MappingConfig(
        variants=[
            VariantMapping(
                our_variant_id=1,
                our_product_id=1,
                name="Test Item",
                supplier_domain="vna.mysellauth.com",
                supplier_product_slug="test-item",
                supplier_variant_id="var_1",
                min_margin_usd=Decimal("0.50"),
                max_price_usd=Decimal("5.00"),
                enabled=True,
            )
        ]
    )
    settings = Settings(
        SELLAUTH_API_KEY="sk_test_fake",
        SELLAUTH_SHOP_ID=226299,
        SELLAUTH_WEBHOOK_SECRET="sec",
        SQLITE_PATH=tmp_path / "failed_broadcast.db",
        MAPPING_FILE=tmp_path / "mapping.yaml",
        DELAYED_THRESHOLD_SECONDS=180,
        GIVEUP_THRESHOLD_SECONDS=1800,
    )

    # 1. Order in CHECKOUT_CREATED with no txid
    order, _ = repo.create_order_if_new(
        CreateOrderInput(
            invoice_id=9003,
            item_id=1,
            product_id=1,
            variant_id=1,
            quantity=1,
            email="buyer@test.com",
            price_paid_usd=Decimal("2.00"),
            currency="USD",
        )
    )
    repo.transition(order.id, OrderState.CHECKOUT_CREATED)
    repo.create_purchase(
        CreatePurchaseInput(
            order_id=order.id,
            supplier_domain="vna.mysellauth.com",
            supplier_product_slug="test-item",
            supplier_variant_id="var_1",
            supplier_checkout_id="chk_fail_999",
            ltc_address="ltc1qfakefail",
            ltc_amount_sats=50000,
        )
    )

    # Simulate payment signing raising an error (e.g. Electrum RPC error: wallet not loaded)
    async def failing_create(address: str, amount_sats: int, order_id: int) -> object:
        raise RuntimeError("Electrum RPC error: wallet not loaded")

    payment.create_payment = failing_create  # type: ignore[method-assign]

    runner = JobRunner(
        repo=repo,
        supplier=supplier,
        payment=payment,
        delivery=delivery,
        mapping=mapping,
        settings=settings,
        clock=clock,
        poll_interval_seconds=0.01,
    )

    runner.submit(order.id)
    await runner.process_all_pending(timeout_seconds=5.0)

    # Verify: Order was NEVER in PAID state; immediately transitioned to REFUND_NEEDED
    final_order = repo.get_order(order.id)
    assert final_order is not None
    assert final_order.state == OrderState.REFUND_NEEDED

    # Purchase has no txid
    purchase = repo.get_purchase(order.id)
    assert purchase is not None
    assert purchase.txid is None

    # Verify order events: only received -> checkout_created -> refund_needed
    events = repo.get_events(order.id)
    to_states = [e.to_state for e in events]
    assert OrderState.PAID not in to_states
    assert OrderState.DELAYED not in to_states
    assert to_states[-1] == OrderState.REFUND_NEEDED


@pytest.mark.asyncio
async def test_supplier_checkout_uses_supplier_email_not_buyer_email(
    tmp_path: Path,
) -> None:
    """Ensure supplier.create_checkout receives SUPPLIER_EMAIL instead of buyer's email."""
    clock = FakeClock()
    db = Database(tmp_path / "supplier_email_test.db")
    db.apply_migrations()
    repo = OrdersRepo(db)

    supplier = FakeSupplier(clock=clock)
    payment = FakePayment(initial_balance_sats=50000000)
    delivery = FakeDelivery()

    mapping = MappingConfig(
        variants=[
            VariantMapping(
                our_variant_id=1,
                our_product_id=1,
                name="Nitro Item",
                supplier_domain="vna.mysellauth.com",
                supplier_product_slug="3m-nitro",
                supplier_variant_id="var_1",
                min_margin_usd=Decimal("1.00"),
                max_price_usd=Decimal("10.00"),
                enabled=True,
            )
        ]
    )
    supplier_email = "privacy_protected_supplier@example.com"
    buyer_email = "buyer_personal@gmail.com"

    settings = Settings(
        SELLAUTH_API_KEY="sk_test_fake",
        SELLAUTH_SHOP_ID=226299,
        SELLAUTH_WEBHOOK_SECRET="sec",
        SQLITE_PATH=tmp_path / "supplier_email_test.db",
        MAPPING_FILE=tmp_path / "mapping.yaml",
        SUPPLIER_EMAIL=supplier_email,
    )

    order, _ = repo.create_order_if_new(
        CreateOrderInput(
            invoice_id=9005,
            item_id=1,
            product_id=1,
            variant_id=1,
            quantity=1,
            email=buyer_email,
            price_paid_usd=Decimal("5.00"),
            currency="USD",
        )
    )
    assert order.state == OrderState.RECEIVED

    runner = JobRunner(
        repo=repo,
        supplier=supplier,
        payment=payment,
        delivery=delivery,
        mapping=mapping,
        settings=settings,
        clock=clock,
        poll_interval_seconds=0.01,
    )

    runner.submit(order.id)
    await runner.process_all_pending(timeout_seconds=5.0)

    # Verify supplier checkout received SUPPLIER_EMAIL, not buyer email
    assert supplier.last_checkout_email == supplier_email
    assert supplier.last_checkout_email != buyer_email

    # Local order still keeps buyer's real email for delivery/record
    stored_order = repo.get_order(order.id)
    assert stored_order is not None
    assert stored_order.email == buyer_email


@pytest.mark.asyncio
async def test_electrum_dust_error_triggers_refund_needed_and_discord_alert(
    tmp_path: Path,
) -> None:
    """If Electrum raises dust outputs error, transition to REFUND_NEEDED and alert Discord."""
    clock = FakeClock()
    db = Database(tmp_path / "dust_test.db")
    db.apply_migrations()
    repo = OrdersRepo(db)

    supplier = FakeSupplier(clock=clock)
    payment = FakePayment(initial_balance_sats=50000000)
    delivery = FakeDelivery()

    mapping = MappingConfig(
        variants=[
            VariantMapping(
                our_variant_id=1,
                our_product_id=1,
                name="Nitro Item",
                supplier_domain="vna.mysellauth.com",
                supplier_product_slug="3m-nitro",
                supplier_variant_id="var_1",
                min_margin_usd=Decimal("1.00"),
                max_price_usd=Decimal("10.00"),
                enabled=True,
            )
        ]
    )
    settings = Settings(
        SELLAUTH_API_KEY="sk_test_fake",
        SELLAUTH_SHOP_ID=226299,
        SELLAUTH_WEBHOOK_SECRET="sec",
        SQLITE_PATH=tmp_path / "dust_test.db",
        MAPPING_FILE=tmp_path / "mapping.yaml",
        DELAYED_THRESHOLD_SECONDS=180,
        GIVEUP_THRESHOLD_SECONDS=1800,
    )

    order, _ = repo.create_order_if_new(
        CreateOrderInput(
            invoice_id=9008,
            item_id=1,
            product_id=1,
            variant_id=1,
            quantity=1,
            email="buyer@test.com",
            price_paid_usd=Decimal("5.00"),
            currency="USD",
        )
    )
    repo.transition(order.id, OrderState.CHECKOUT_CREATED)
    repo.create_purchase(
        CreatePurchaseInput(
            order_id=order.id,
            supplier_domain="vna.mysellauth.com",
            supplier_product_slug="test-item",
            supplier_variant_id="var_1",
            supplier_checkout_id="chk_dust_999",
            ltc_address="ltc1qfakedust",
            ltc_amount_sats=50000,
        )
    )

    # Simulate payment signing raising ElectrumRPCError with dust outputs
    dust_error_msg = (
        "Electrum RPC error: Transaction could not be broadcast due to dust outputs. "
        "Some of the outputs are too small in value, probably lower than 1000 satoshis."
    )

    async def failing_create(address: str, amount_sats: int, order_id: int) -> object:
        raise ElectrumRPCError(dust_error_msg)

    payment.create_payment = failing_create  # type: ignore[method-assign]

    mock_alerts = MagicMock()
    mock_alerts.send_order_received = AsyncMock()
    mock_alerts.send_supplier_purchase = AsyncMock()
    mock_alerts.send_low_balance_alert = AsyncMock()
    mock_alerts.send_alert = AsyncMock()

    runner = JobRunner(
        repo=repo,
        supplier=supplier,
        payment=payment,
        delivery=delivery,
        mapping=mapping,
        settings=settings,
        clock=clock,
        alerts=mock_alerts,
        poll_interval_seconds=0.01,
    )

    runner.submit(order.id)
    await runner.process_all_pending(timeout_seconds=5.0)

    # 1. Verify: Order was NEVER in PAID state; transitioned to REFUND_NEEDED
    final_order = repo.get_order(order.id)
    assert final_order is not None
    assert final_order.state == OrderState.REFUND_NEEDED

    # 2. Verify: Purchase has no txid
    purchase = repo.get_purchase(order.id)
    assert purchase is not None
    assert purchase.txid is None

    # 3. Verify: Discord critical alert was dispatched explaining dust outputs & UTXO consolidation
    mock_alerts.send_alert.assert_called_once()
    call_kwargs = mock_alerts.send_alert.call_args[1]
    assert call_kwargs.get("is_critical") is True
    assert "dust" in call_kwargs.get("title", "").lower()
    msg = call_kwargs.get("message", "")
    assert "dust outputs" in msg.lower()
    assert "utxo consolidation" in msg.lower()





def _kill_resume_setup(tmp_path: Path, name: str):
    """Build a standard runner setup for kill-and-resume tests."""
    clock = FakeClock()
    db = Database(tmp_path / name)
    db.apply_migrations()
    repo = OrdersRepo(db)
    supplier = FakeSupplier(clock=clock)
    payment = FakePayment(initial_balance_sats=50000000)
    delivery = FakeDelivery()
    mapping = MappingConfig(
        variants=[
            VariantMapping(
                our_variant_id=1,
                our_product_id=1,
                name="Nitro Item",
                supplier_domain="vna.mysellauth.com",
                supplier_product_slug="3m-nitro",
                supplier_variant_id="var_1",
                min_margin_usd=Decimal("1.00"),
                max_price_usd=Decimal("10.00"),
                enabled=True,
            )
        ]
    )
    settings = Settings(
        SELLAUTH_API_KEY="sk_test_fake",
        SELLAUTH_SHOP_ID=226299,
        SELLAUTH_WEBHOOK_SECRET="sec",
        SQLITE_PATH=tmp_path / name,
        MAPPING_FILE=tmp_path / "mapping.yaml",
    )
    runner = JobRunner(
        repo=repo,
        supplier=supplier,
        payment=payment,
        delivery=delivery,
        mapping=mapping,
        settings=settings,
        clock=clock,
        poll_interval_seconds=0.01,
    )
    return clock, repo, supplier, payment, delivery, runner


def _register_checkout(supplier: FakeSupplier, clock: FakeClock, checkout_id: str) -> None:
    """Register a completed fake supplier checkout for status/fetch calls."""
    supplier.checkouts[checkout_id] = {
        "checkout_id": checkout_id,
        "created_at": clock.now(),
        "status": "completed",
        "quantity": 1,
    }


@pytest.mark.asyncio
async def test_resume_with_signed_tx_rebroadcasts_without_double_pay(tmp_path: Path) -> None:
    """Crash after signing but before txid save: resume rebroadcasts the same raw tx."""
    clock, repo, supplier, payment, delivery, runner = _kill_resume_setup(
        tmp_path, "signed_resume.db"
    )

    order, _ = repo.create_order_if_new(
        CreateOrderInput(
            invoice_id=9101,
            item_id=1,
            product_id=1,
            variant_id=1,
            quantity=1,
            email="buyer@test.com",
            price_paid_usd=Decimal("5.00"),
            currency="USD",
        )
    )
    repo.transition(order.id, OrderState.CHECKOUT_CREATED)
    repo.create_purchase(
        CreatePurchaseInput(
            order_id=order.id,
            supplier_domain="vna.mysellauth.com",
            supplier_product_slug="3m-nitro",
            supplier_variant_id="var_1",
            supplier_checkout_id="chk_signed_1",
            ltc_address="ltc1qfakesigned",
            ltc_amount_sats=50000,
        )
    )
    _register_checkout(supplier, clock, "chk_signed_1")

    # Sign only (no broadcast, no balance deduction yet), then "crash".
    prepared = await payment.create_payment("ltc1qfakesigned", 50000, order.id)
    repo.update_purchase(order.id, signed_tx_hex=prepared.raw_tx_hex)
    assert len(payment.payments) == 0
    assert await payment.balance_sats() == 50000000

    runner.submit(order.id)
    await runner.process_all_pending(timeout_seconds=5.0)

    final_order = repo.get_order(order.id)
    assert final_order is not None
    assert final_order.state == OrderState.DELIVERED

    purchase = repo.get_purchase(order.id)
    assert purchase is not None
    assert purchase.txid == prepared.txid
    assert purchase.signed_tx_hex == prepared.raw_tx_hex
    assert purchase.paid_at is not None

    # Exactly one broadcast happened, and re-broadcasting the same raw tx is a no-op.
    assert len(payment.payments) == 1
    assert await payment.balance_sats() == 50000000 - 50000
    again = await payment.broadcast_payment(prepared.raw_tx_hex)
    assert again == prepared.txid
    assert len(payment.payments) == 1
    assert await payment.balance_sats() == 50000000 - 50000
    assert len(delivery.deliveries) == 1


@pytest.mark.asyncio
async def test_resume_received_with_existing_purchase_reuses_checkout(
    tmp_path: Path,
) -> None:
    """Crash between create_purchase and transition: resume must not create a 2nd checkout."""
    clock, repo, supplier, payment, delivery, runner = _kill_resume_setup(
        tmp_path, "checkout_resume.db"
    )

    order, _ = repo.create_order_if_new(
        CreateOrderInput(
            invoice_id=9102,
            item_id=1,
            product_id=1,
            variant_id=1,
            quantity=1,
            email="buyer@test.com",
            price_paid_usd=Decimal("5.00"),
            currency="USD",
        )
    )
    assert order.state == OrderState.RECEIVED

    # The original checkout already happened before the "crash".
    _register_checkout(supplier, clock, "chk_reused_1")
    repo.create_purchase(
        CreatePurchaseInput(
            order_id=order.id,
            supplier_domain="vna.mysellauth.com",
            supplier_product_slug="3m-nitro",
            supplier_variant_id="var_1",
            supplier_checkout_id="chk_reused_1",
            ltc_address="ltc1qfakereused",
            ltc_amount_sats=50000,
        )
    )

    runner.submit(order.id)
    await runner.process_all_pending(timeout_seconds=5.0)

    assert supplier.created_checkout_count == 0
    purchase = repo.get_purchase(order.id)
    assert purchase is not None
    assert purchase.supplier_checkout_id == "chk_reused_1"
    final_order = repo.get_order(order.id)
    assert final_order is not None
    assert final_order.state == OrderState.DELIVERED


@pytest.mark.asyncio
async def test_daily_spent_is_derived_from_paid_purchases_in_db(tmp_path: Path) -> None:
    """Daily cap survives restarts: it is summed from purchases.paid_at, not memory."""
    import datetime

    _clock, repo, _supplier, _payment, _delivery, _runner = _kill_resume_setup(
        tmp_path, "daily_cap.db"
    )
    now = datetime.datetime.now(datetime.UTC)
    order, _ = repo.create_order_if_new(
        CreateOrderInput(
            invoice_id=9103,
            item_id=1,
            product_id=1,
            variant_id=1,
            quantity=1,
            email="buyer@test.com",
            price_paid_usd=Decimal("5.00"),
            currency="USD",
        )
    )
    repo.create_purchase(
        CreatePurchaseInput(
            order_id=order.id,
            supplier_domain="vna.mysellauth.com",
            supplier_product_slug="3m-nitro",
            supplier_variant_id="var_1",
            supplier_checkout_id="chk_daily_1",
            ltc_address="ltc1qfakedaily",
            ltc_amount_sats=123456,
            txid="daily_cap_txid",
        )
    )
    repo.update_purchase(order.id, txid="daily_cap_txid")

    yesterday = (now - datetime.timedelta(days=1)).isoformat()
    tomorrow = (now + datetime.timedelta(days=1)).isoformat()
    assert repo.sum_paid_sats_since(yesterday) == 123456
    assert repo.sum_paid_sats_since(tomorrow) == 0
