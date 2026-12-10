"""Payment adapter protocol definition."""

from __future__ import annotations

from typing import Protocol, runtime_checkable

from resell.models import PreparedPayment


@runtime_checkable
class PaymentAdapter(Protocol):
    """Protocol for cryptocurrency payment operations."""

    async def balance_sats(self) -> int:
        """Return available wallet balance in Satoshis."""
        ...

    async def create_payment(
        self, address: str, amount_sats: int, order_id: int
    ) -> PreparedPayment:
        """Sign a payment transaction without broadcasting it."""
        ...

    async def broadcast_payment(self, raw_tx_hex: str) -> str:
        """Broadcast a previously signed raw transaction and return its txid."""
        ...

    async def pay(self, address: str, amount_sats: int, order_id: int) -> str:
        """Broadcast a Litecoin transaction and return the transaction ID (txid)."""
        ...
