"""Tests for buyer custom-field relay and service-mode delivery."""

from __future__ import annotations

from decimal import Decimal
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from resell.adapters.delivery_fake import FakeDelivery
from resell.adapters.payment_fake import FakePayment
from resell.adapters.supplier_fake import FakeSupplier
from resell.adapters.supplier_scrape import (
    SupplierParseError,
    SupplierScraper,
    validate_required_custom_fields,
)
from resell.clock import FakeClock
from resell.config import MappingConfig, Settings, VariantMapping
from resell.db import Database
from resell.jobs import SERVICE_COMPLETION_MESSAGE, JobRunner
from resell.models import CreateOrderInput
from resell.orders import OrdersRepo
from resell.states import OrderState
from resell.webhook import normalize_custom_fields


def test_normalize_custom_fields_shapes() -> None:
    """Dict, list-of-answers, and empty payloads all normalize safely."""
    assert normalize_custom_fields(None) is None
    assert normalize_custom_fields({}) is None
    assert normalize_custom_fields("nope") is None
    assert normalize_custom_fields({"server_invite": "https://discord.gg/x"}) == {
        "server_invite": "https://discord.gg/x"
    }
    assert normalize_custom_fields(
        [
            {"name": "server_invite", "value": "https://discord.gg/x"},
            {"id": "boost_count", "answer": "14"},
            {"unrelated": True},
            "junk",
        ]
    ) == {"server_invite": "https://discord.gg/x", "boost_count": "14"}


def test_orders_repo_custom_fields_roundtrip(tmp_path: Path) -> None:
    """Custom-field answers persist on the order row as JSON."""
    db = Database(tmp_path / "cf.db")
    db.apply_migrations()
    repo = OrdersRepo(db)
    order, _ = repo.create_order_if_new(
        CreateOrderInput(
            invoice_id=9201,
            item_id=1,
            product_id=1,
            variant_id=1,
            quantity=1,
            email="buyer@test.com",
            price_paid_usd=Decimal("5.00"),
            currency="USD",
            custom_fields={"server_invite": "https://discord.gg/x", "boost_count": "14"},
        )
    )
    stored = repo.get_order(order.id)
    assert stored is not None
    assert stored.custom_fields == {
        "server_invite": "https://discord.gg/x",
        "boost_count": "14",
    }


def _mapping(**overrides: object) -> MappingConfig:
    """Build a single-variant mapping for relay/service tests."""
    fields: dict[str, object] = {
        "our_variant_id": 1,
        "our_product_id": 1,
        "name": "Boost Service",
        "supplier_domain": "vna.mysellauth.com",
        "supplier_product_slug": "boosts",
        "supplier_variant_id": "var_nitro_3m",
        "min_margin_usd": Decimal("1.00"),
        "max_price_usd": Decimal("10.00"),
        "enabled": True,
    }
    fields.update(overrides)
    return MappingConfig(variants=[VariantMapping(**fields)])  # type: ignore[arg-type]


def _runner(
    tmp_path: Path,
    name: str,
    mapping: MappingConfig,
    supplier: FakeSupplier,
) -> tuple[OrdersRepo, FakePayment, FakeDelivery, JobRunner]:
    """Wire an isolated runner with fake adapters."""
    clock = FakeClock()
    db = Database(tmp_path / name)
    db.apply_migrations()
    repo = OrdersRepo(db)
    payment = FakePayment(initial_balance_sats=50000000)
    delivery = FakeDelivery()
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
    return repo, payment, delivery, runner


@pytest.mark.asyncio
async def test_custom_fields_relayed_to_supplier_checkout(tmp_path: Path) -> None:
    """Buyer answers are translated (our keys -> supplier keys) at checkout."""
    supplier = FakeSupplier()
    mapping = _mapping(
        delivery_mode="service",
        supplier_custom_fields={"server_invite": "invite_link", "boost_count": "amount"},
    )
    repo, payment, delivery, runner = _runner(tmp_path, "relay.db", mapping, supplier)
    order, _ = repo.create_order_if_new(
        CreateOrderInput(
            invoice_id=9202,
            item_id=1,
            product_id=1,
            variant_id=1,
            quantity=1,
            email="buyer@test.com",
            price_paid_usd=Decimal("5.00"),
            currency="USD",
            custom_fields={
                "server_invite": "https://discord.gg/example",
                "boost_count": "14",
            },
        )
    )

    runner.submit(order.id)
    await runner.process_all_pending(timeout_seconds=5.0)

    assert supplier.last_custom_fields == {
        "invite_link": "https://discord.gg/example",
        "amount": "14",
    }
    final = repo.get_order(order.id)
    assert final is not None
    assert final.state == OrderState.DELIVERED
    assert len(payment.payments) == 1
    assert len(delivery.deliveries) == 1


@pytest.mark.asyncio
async def test_missing_mapped_custom_field_fails_closed_before_checkout(
    tmp_path: Path,
) -> None:
    """A missing mapped answer refunds the order without touching the supplier."""
    supplier = FakeSupplier()
    mapping = _mapping(
        delivery_mode="service",
        supplier_custom_fields={"server_invite": "invite_link", "boost_count": "amount"},
    )
    repo, payment, _delivery, runner = _runner(tmp_path, "missing_cf.db", mapping, supplier)
    order, _ = repo.create_order_if_new(
        CreateOrderInput(
            invoice_id=9203,
            item_id=1,
            product_id=1,
            variant_id=1,
            quantity=1,
            email="buyer@test.com",
            price_paid_usd=Decimal("5.00"),
            currency="USD",
            custom_fields={"server_invite": "https://discord.gg/example"},
        )
    )

    runner.submit(order.id)
    await runner.process_all_pending(timeout_seconds=5.0)

    final = repo.get_order(order.id)
    assert final is not None
    assert final.state == OrderState.REFUND_NEEDED
    assert supplier.created_checkout_count == 0
    assert len(payment.payments) == 0


@pytest.mark.asyncio
async def test_service_mode_empty_completion_delivers_completion_message(
    tmp_path: Path,
) -> None:
    """Service suppliers returning no items still deliver a completion notice."""
    supplier = FakeSupplier()
    supplier.empty_delivery = True
    mapping = _mapping(delivery_mode="service")
    repo, _payment, delivery, runner = _runner(tmp_path, "service_empty.db", mapping, supplier)
    order, _ = repo.create_order_if_new(
        CreateOrderInput(
            invoice_id=9204,
            item_id=1,
            product_id=1,
            variant_id=1,
            quantity=1,
            email="buyer@test.com",
            price_paid_usd=Decimal("5.00"),
            currency="USD",
        )
    )

    runner.submit(order.id)
    await runner.process_all_pending(timeout_seconds=5.0)

    final = repo.get_order(order.id)
    assert final is not None
    assert final.state == OrderState.DELIVERED
    assert delivery.deliveries[0]["items"] == [SERVICE_COMPLETION_MESSAGE]


def test_validate_required_custom_fields() -> None:
    """Required supplier fields must have answers; optional ones may be absent."""
    defs = [
        {"id": "server_invite", "required": True},
        {"name": "note", "required": False},
    ]
    with pytest.raises(SupplierParseError):
        validate_required_custom_fields(defs, {"note": "hi"})
    validate_required_custom_fields(defs, {"server_invite": "https://discord.gg/x"})
    validate_required_custom_fields([], None)
    validate_required_custom_fields(None, None)


def _scraper_html() -> str:
    """Supplier page carrying a required custom-field definition."""
    return """
    <html><body>
    <script>
        const form = { product: {"id": 685714, "custom_fields": [
            {"id": "invite_link", "required": true},
            {"id": "note", "required": false}
        ]}, activeVariant: null };
        const shopId = '169044';
    </script>
    <altcha-widget
        challengejson='{"algorithm":"SHA-256","challenge":"101b263f","maxnumber":100,"salt":"salt123","signature":"sig"}'
    ></altcha-widget>
    </body></html>
    """


def _mock_scraper_session(html_page: str) -> MagicMock:
    """Mocked AsyncSession: page GET, checkout POST, legacy payment POST."""
    resp_page = MagicMock(status_code=200, text=html_page)
    resp_checkout = MagicMock(status_code=200)
    resp_checkout.json.return_value = {
        "url": "https://supplier.example/invoice/inv_cf_1",
        "invoice": {"id": 1},
    }
    resp_payment = MagicMock(status_code=200)
    resp_payment.json.return_value = {
        "crypto_address": "ltc1qfakeaddress9999",
        "crypto_amount": "0.00500000",
    }
    session = MagicMock()
    session.get = AsyncMock(return_value=resp_page)
    session.post = AsyncMock(side_effect=[resp_checkout, resp_payment])
    return session


@pytest.mark.asyncio
async def test_scraper_checkout_includes_custom_fields_in_cart() -> None:
    """Translated answers land in the cart item payload sent to the supplier."""
    session = _mock_scraper_session(_scraper_html())
    with (
        patch("resell.adapters.supplier_scrape.AsyncSession") as session_cls,
        patch(
            "resell.adapters.supplier_scrape.solve_altcha",
            return_value={"base64_payload": "fake_b64"},
        ),
    ):
        session_cls.return_value.__aenter__.return_value = session
        ref = await SupplierScraper().create_checkout(
            domain="supplier.example",
            product_slug="boosts",
            variant_id="1087829",
            quantity=1,
            email="supplier_orders@example.com",
            custom_fields={"invite_link": "https://discord.gg/example"},
        )

    assert ref.ltc_address == "ltc1qfakeaddress9999"
    payload = session.post.call_args_list[0].kwargs["json"]
    assert payload["cart"][0]["custom_fields"] == {
        "invite_link": "https://discord.gg/example"
    }


@pytest.mark.asyncio
async def test_scraper_checkout_missing_required_field_raises_before_post() -> None:
    """Missing a supplier-required answer aborts before any checkout POST."""
    session = _mock_scraper_session(_scraper_html())
    with (
        patch("resell.adapters.supplier_scrape.AsyncSession") as session_cls,
        patch(
            "resell.adapters.supplier_scrape.solve_altcha",
            return_value={"base64_payload": "fake_b64"},
        ),
    ):
        session_cls.return_value.__aenter__.return_value = session
        with pytest.raises(SupplierParseError):
            await SupplierScraper().create_checkout(
                domain="supplier.example",
                product_slug="boosts",
                variant_id="1087829",
                quantity=1,
                email="supplier_orders@example.com",
                custom_fields={"note": "no invite here"},
            )

    session.post.assert_not_called()
