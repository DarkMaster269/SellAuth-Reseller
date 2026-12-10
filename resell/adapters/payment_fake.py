"""Configurable in-memory payment fake for chaos testing."""

from __future__ import annotations

import asyncio
from typing import Any

from resell.models import PreparedPayment


class FakePayment:
    """Deterministic payment fake tracking payments and enforcing single-thread execution."""

    def __init__(self, initial_balance_sats: int = 100000000) -> None:
        self._balance = initial_balance_sats
        self.payments: list[dict[str, Any]] = []
        self._seq = 0
        self.fail_on_pay = False

        # Two-phase (sign -> persist -> broadcast) state
        self._prepared: dict[str, dict[str, Any]] = {}
        self._broadcasted: dict[str, str] = {}

        # Concurrency verification
        self._active_pay_calls = 0
        self.max_concurrent_pay_calls = 0

    async def balance_sats(self) -> int:
        """Return fake wallet balance."""
        return self._balance

    def set_balance(self, sats: int) -> None:
        """Set fake wallet balance directly."""
        self._balance = sats

    async def create_payment(
        self, address: str, amount_sats: int, order_id: int
    ) -> PreparedPayment:
        """Sign (prepare) a payment without deducting balance or broadcasting."""
        if amount_sats <= 0:
            raise ValueError(f"Amount must be positive Satoshis (got {amount_sats}).")
        self._seq += 1
        txid = f"fake_ltc_txid_{self._seq:05d}_{order_id}"
        raw_tx_hex = f"fake-raw-{self._seq}-{order_id}-{address}-{amount_sats}"
        self._prepared[raw_tx_hex] = {
            "txid": txid,
            "address": address,
            "amount_sats": amount_sats,
            "order_id": order_id,
        }
        return PreparedPayment(raw_tx_hex=raw_tx_hex, txid=txid)

    async def broadcast_payment(self, raw_tx_hex: str) -> str:
        """Broadcast a prepared raw transaction; rebroadcasting is idempotent."""
        if raw_tx_hex in self._broadcasted:
            return self._broadcasted[raw_tx_hex]

        prepared = self._prepared.get(raw_tx_hex)
        if prepared is None:
            raise RuntimeError(f"Unknown prepared transaction: {raw_tx_hex!r}")

        self._active_pay_calls += 1
        self.max_concurrent_pay_calls = max(
            self.max_concurrent_pay_calls,
            self._active_pay_calls,
        )
        try:
            await asyncio.sleep(0.001)
            if self.fail_on_pay:
                raise RuntimeError("Fake payment broadcast failed.")

            amount_sats = int(prepared["amount_sats"])
            if amount_sats > self._balance:
                raise RuntimeError(
                    f"Insufficient funds: required {amount_sats} sats, available {self._balance}"
                )

            self._balance -= amount_sats
            txid = str(prepared["txid"])
            self._broadcasted[raw_tx_hex] = txid
            self.payments.append(
                {
                    "txid": txid,
                    "address": prepared["address"],
                    "amount_sats": amount_sats,
                    "order_id": prepared["order_id"],
                    "raw_tx_hex": raw_tx_hex,
                }
            )
            return txid
        finally:
            self._active_pay_calls -= 1

    async def pay(self, address: str, amount_sats: int, order_id: int) -> str:
        """Simulate paying LTC to an address (create + broadcast)."""
        prepared = await self.create_payment(address, amount_sats, order_id)
        return await self.broadcast_payment(prepared.raw_tx_hex)
