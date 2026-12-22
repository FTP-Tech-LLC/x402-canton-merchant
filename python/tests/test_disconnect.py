"""A payer who leaves, on a real server (uvicorn for ASGI, werkzeug for WSGI)."""

from __future__ import annotations

import base64
import json
import time
from collections.abc import Callable

import httpx
import pytest

from ftptech_x402_canton import MemoryStore
from tests.mock_facilitator import PAYER as PAYER_PARTY
from tests.mock_facilitator import Answer, MockFacilitator, pending
from tests.stores import SpyStore
from tests.support import Harness, Out, Seen, tx_hash, wait_until


@pytest.mark.parametrize("http_impl", ["h11", "httptools"])
def test_payer_leaves_during_settle_then_the_retry_is_served_once(
    make: Callable[..., Harness], facilitator: MockFacilitator, http_impl: str
) -> None:
    """``http_impl`` is uvicorn's HTTP parser (ASGI only); both must report the disconnect."""
    harness = make(http=http_impl)
    facilitator.settle_queue.append(
        Answer(
            200,
            {
                "success": True,
                "transaction": "1220u" + tx_hash(1)[-60:],
                "network": "canton:mainnet",
                "payer": PAYER_PARTY,
            },
            delay=0.6,
        )
    )
    harness.send_and_leave(1)
    assert wait_until(lambda: harness.server.registry.__len__() == 0, 10)
    assert harness.runs == 1  # the handler ran, the body went nowhere
    settles = facilitator.count("/settle")
    verifies = facilitator.count("/verify")

    retry = harness.pay(1)
    assert retry.status_code == 200, retry.text
    assert harness.runs == 2  # served once on the retry
    assert (
        facilitator.count("/settle") == settles
    )  # the recorded updateId is delivered, no second /settle
    assert facilitator.count("/verify") == verifies  # and no second /verify (it would say expired)
    assert harness.seen[-1].payer == PAYER_PARTY
    assert harness.seen[-1].retry is True
    assert harness.receipt(retry) is not None

    replay = harness.pay(1)
    assert replay.status_code == 402
    assert replay.json() == {"error": "payment_already_redeemed"}
    assert harness.runs == 2


def test_payer_gone_before_settle_is_not_charged_and_the_retry_works(
    make: Callable[..., Harness], facilitator: MockFacilitator
) -> None:
    harness = make()

    def slow_handler(seen: Seen) -> Out:
        time.sleep(0.6)
        return Out()

    harness.handler = slow_handler
    import socket

    request = (
        f"GET /paid HTTP/1.1\r\nHost: x\r\nPAYMENT-SIGNATURE: {harness.header(1)}\r\nConnection: close\r\n\r\n"
    ).encode()
    sock = socket.create_connection(("127.0.0.1", harness.port), timeout=10)
    sock.sendall(request)
    assert wait_until(lambda: harness.runs == 1, 10)
    sock.shutdown(socket.SHUT_RDWR)
    sock.close()
    assert wait_until(lambda: len(harness.server.registry) == 0, 10)
    assert facilitator.count("/settle") == 0  # nothing was submitted: the payment expires unused

    harness.handler = lambda seen: Out()
    retry = harness.pay(1)
    assert retry.status_code == 200
    assert facilitator.count("/settle") == 1


def leave_while_the_handler_runs(harness: Harness, n: int = 1) -> None:
    """Resend payment ``n`` on a raw socket and close it once the handler has started (or after 1 s)."""
    import socket

    before = harness.runs
    request = (
        f"GET /paid HTTP/1.1\r\nHost: x\r\nPAYMENT-SIGNATURE: {harness.header(n)}\r\nConnection: close\r\n\r\n"
    ).encode()
    sock = socket.create_connection(("127.0.0.1", harness.port), timeout=10)
    sock.sendall(request)
    wait_until(lambda: harness.runs > before, 1.0)
    sock.shutdown(socket.SHUT_RDWR)
    sock.close()
    assert wait_until(lambda: len(harness.server.registry) == 0, 10)


def leave_at_once(harness: Harness, spy: SpyStore, n: int = 1) -> None:
    """Send payment ``n`` on a raw socket and close it right away; wait until the gate is done."""
    import socket

    locks = spy.names().count("lock")
    request = (
        f"GET /paid HTTP/1.1\r\nHost: x\r\nPAYMENT-SIGNATURE: {harness.header(n)}\r\nConnection: close\r\n\r\n"
    ).encode()
    with socket.create_connection(("127.0.0.1", harness.port), timeout=10) as sock:
        sock.sendall(request)
        sock.shutdown(socket.SHUT_RDWR)
    assert wait_until(lambda: spy.names().count("lock") > locks, 10)
    assert wait_until(lambda: len(harness.server.registry) == 0, 10)


def slow_handler(seen: Seen) -> Out:
    time.sleep(0.4)
    return Out()


NOT_DELIVERED = (
    "the content was not delivered, and this payment cannot be served again: do NOT pay again"
)
NOT_CHARGED = "nothing was charged, and this payment cannot be served again"


def assert_runs_spent(
    response: httpx.Response, update_id: str, message: str = NOT_DELIVERED
) -> None:
    """The final answer once a payment's runs are spent: 402, no offer, no Retry-After."""
    assert response.status_code == 402, response.text
    assert response.json() == {"error": "payment_already_redeemed", "message": message}
    receipt = json.loads(base64.b64decode(response.headers["payment-response"]))
    assert receipt["errorReason"] == "payment_already_redeemed"
    assert receipt["transaction"] == update_id
    assert "payment-required" not in response.headers
    assert "retry-after" not in response.headers


def test_resends_of_a_settled_payment_that_leave_mid_handler_run_it_three_times_at_most(
    make: Callable[..., Harness], facilitator: MockFacilitator
) -> None:
    """The payment is not bound to the request: one settled payment buys three handler runs at
    most, whatever its resends do."""
    harness = make()
    update_id = "1220u" + tx_hash(1)[-60:]
    facilitator.settle_queue.append(
        Answer(
            200,
            {
                "success": True,
                "transaction": update_id,
                "network": "canton:mainnet",
                "payer": PAYER_PARTY,
            },
            delay=0.6,
        )
    )
    harness.send_and_leave(1)  # settled, payer gone: the delivery is withheld
    assert wait_until(lambda: len(harness.server.registry) == 0, 10)
    assert harness.runs == 1

    harness.handler = slow_handler
    for _ in range(4):
        leave_while_the_handler_runs(harness, 1)
    assert harness.runs == 3

    harness.handler = lambda seen: Out()
    assert_runs_spent(harness.pay(1), update_id)
    assert harness.runs == 3
    assert facilitator.count("/settle") == 1
    assert facilitator.count("/verify") == 1


def test_resends_of_an_unsettled_payment_that_leave_mid_handler_run_it_three_times_at_most(
    make: Callable[..., Harness], facilitator: MockFacilitator
) -> None:
    """Nothing is charged while the payer leaves before settle, and the same signature passes
    /verify again: the runs are counted all the same."""
    harness = make()
    harness.handler = slow_handler
    for _ in range(5):
        leave_while_the_handler_runs(harness, 1)
    assert harness.runs == 3
    assert facilitator.count("/settle") == 0
    harness.handler = lambda seen: Out()
    assert_runs_spent(harness.pay(1), "", NOT_CHARGED)
    assert harness.runs == 3


def test_the_retry_of_an_unknown_outcome_asks_settle_before_the_handler(
    make: Callable[..., Harness], facilitator: MockFacilitator
) -> None:
    """/settle committed but every answer was lost: each retry asks /settle again with the same
    bytes before the handler runs, so the outcome is learned and the runs are counted."""
    harness = make(settle_calls=2)
    facilitator.settle_always = pending(commit=True)
    assert harness.pay(1).status_code == 503
    assert harness.runs == 1
    settles = facilitator.count("/settle")
    facilitator.settle_always = None  # the facilitator now answers already_settled
    harness.handler = slow_handler
    for _ in range(4):
        leave_while_the_handler_runs(harness, 1)
    assert harness.runs == 3
    assert facilitator.count("/settle") == settles + 1  # asked once, then recorded as settled
    harness.handler = lambda seen: Out()
    assert_runs_spent(harness.pay(1), facilitator.update_id(tx_hash(1)))
    assert harness.runs == 3


def test_a_payer_gone_before_the_handler_still_learns_the_outcome_and_spends_no_run(
    make: Callable[..., Harness], facilitator: MockFacilitator
) -> None:
    spy = SpyStore()
    harness = make(settle_calls=2, store=spy)
    facilitator.settle_always = pending(commit=True)
    assert harness.pay(1).status_code == 503
    settles = facilitator.count("/settle")
    facilitator.settle_always = None
    update_id = facilitator.update_id(tx_hash(1))
    already = {
        "success": False,
        "errorReason": "invalid_exact_canton_payment_already_settled",
        "transaction": update_id,
        "network": "canton:mainnet",
        "payer": PAYER_PARTY,
    }
    facilitator.settle_queue.append(Answer(200, already, delay=0.3))  # the payer leaves meanwhile
    leave_at_once(harness, spy, 1)
    assert facilitator.count("/settle") == settles + 1  # asked although the payer had left
    assert harness.runs == 1  # and nothing ran for a payer who was gone
    served = harness.pay(1)
    assert served.status_code == 200, served.text
    assert harness.runs == 2
    assert facilitator.count("/settle") == settles + 1


def test_a_payer_gone_before_the_handler_spends_no_run(
    make: Callable[..., Harness], facilitator: MockFacilitator
) -> None:
    spy = SpyStore()
    harness = make(store=spy)
    harness.offer()
    for _ in range(3):
        facilitator.verify_queue.append(
            Answer(200, {"isValid": True, "payer": PAYER_PARTY}, delay=0.3)
        )  # the payer leaves during /verify
        leave_at_once(harness, spy, 1)
    assert harness.runs == 0
    calls = 0

    def fails_twice(seen: Seen) -> Out:
        nonlocal calls
        calls += 1
        return Out(502) if calls < 3 else Out()

    harness.handler = fails_twice
    assert [harness.pay(1).status_code for _ in range(3)] == [502, 502, 200]
    assert harness.runs == 3


def test_a_429_from_the_merchant_does_not_spend_a_run(
    make: Callable[..., Harness], facilitator: MockFacilitator
) -> None:
    harness = make()
    answers = [429] * 4 + [502] * 3 + [200]
    harness.handler = lambda seen: Out(answers[harness.runs - 1], b'{"x":1}')
    statuses = [harness.pay(1).status_code for _ in answers]
    assert statuses == [429] * 4 + [502] * 3 + [402]  # the 429s spent nothing; the 502s spent all
    assert harness.runs == 7


def test_a_429_on_the_retry_of_a_withheld_payment_is_503_and_spends_no_run(
    make: Callable[..., Harness], facilitator: MockFacilitator
) -> None:
    harness = make()
    update_id = "1220u" + tx_hash(1)[-60:]
    facilitator.settle_queue.append(
        Answer(
            200,
            {
                "success": True,
                "transaction": update_id,
                "network": "canton:mainnet",
                "payer": PAYER_PARTY,
            },
            delay=0.6,
        )
    )
    harness.send_and_leave(1)  # run 1: settled, payer gone: withheld
    assert wait_until(lambda: len(harness.server.registry) == 0, 10)
    harness.handler = lambda seen: Out(429, b'{"error":"slow down"}')
    statuses = [harness.pay(1).status_code for _ in range(4)]
    harness.handler = lambda seen: Out(502, b'{"error":"upstream"}')
    statuses.append(harness.pay(1).status_code)  # run 2
    last = harness.pay(1)  # run 3: refused, and no run is left for a retry
    harness.handler = lambda seen: Out()
    assert statuses == [503] * 5
    assert_runs_spent(last, update_id)
    assert_runs_spent(harness.pay(1), update_id)
    assert harness.runs == 7


def test_the_answer_on_the_last_run_is_the_final_one(
    make: Callable[..., Harness], facilitator: MockFacilitator
) -> None:
    """Two upstream failures, then the third run settles with an unknown outcome: no run is left,
    so the payer is not told to retry."""
    harness = make(settle_calls=2)
    answers = [502, 502, 200]
    harness.handler = lambda seen: Out(answers[harness.runs - 1])
    assert [harness.pay(1).status_code for _ in range(2)] == [502, 502]
    facilitator.settle_always = pending(commit=True)
    assert_runs_spent(harness.pay(1), "")
    facilitator.settle_always = None
    assert_runs_spent(harness.pay(1), facilitator.update_id(tx_hash(1)))
    assert harness.runs == 3


def test_two_servers_on_one_redis_share_the_runs(
    make: Callable[..., Harness], facilitator: MockFacilitator
) -> None:
    from ftptech_x402_canton import RedisStore
    from tests.stores import FakeRedis

    store = RedisStore(FakeRedis(), "p:")
    a, b = make(store=store), make(store=store)
    a.handler = b.handler = lambda seen: Out(502, b'{"error":"upstream"}')
    statuses = [h.pay(1).status_code for h in (a, b, a, b, a)]
    assert statuses == [502, 502, 502, 402, 402]
    assert a.runs + b.runs == 3


def test_the_runs_of_a_recorded_payment_lapse_with_its_record(
    make: Callable[..., Harness], facilitator: MockFacilitator
) -> None:
    class Clock:
        now = 1_000_000.0

        def __call__(self) -> float:
            return self.now

    clock = Clock()
    harness = make(store=MemoryStore(clock=clock))
    update_id = "1220u" + tx_hash(1)[-60:]
    facilitator.settle_queue.append(
        Answer(
            200,
            {
                "success": True,
                "transaction": update_id,
                "network": "canton:mainnet",
                "payer": PAYER_PARTY,
            },
            delay=0.6,
        )
    )

    def first(seen: Seen) -> Out:
        clock.now += 120  # the first run takes two minutes
        return Out()

    harness.handler = first
    harness.send_and_leave(1)  # run 1: settled, the payer gone: withheld
    assert wait_until(lambda: len(harness.server.registry) == 0, 10)
    harness.handler = slow_handler
    for _ in range(2):
        leave_while_the_handler_runs(harness, 1)  # runs 2 and 3
    harness.handler = lambda seen: Out()
    assert_runs_spent(harness.pay(1), update_id)
    clock.now += 26 * 3600 - 60  # run 1 was taken two minutes before the record was written
    assert_runs_spent(harness.pay(1), update_id)
    assert harness.runs == 3
