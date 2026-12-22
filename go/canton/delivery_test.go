package canton

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// Rule 10: one delivery per payment.

func TestCanonicalHashSpellings(t *testing.T) {
	bare := strings.Repeat("ab", 32)
	cases := map[string]string{
		bare:                           bare,
		"1220" + bare:                  bare, // 68 characters: the multihash prefix is stripped
		"  1220" + bare + "\n":         bare,
		strings.ToUpper(bare):          bare,
		"1220" + strings.ToUpper(bare): bare,
		"1220abcd":                     "1220abcd",           // not 68 characters: kept
		"1220" + bare + "00":           "1220" + bare + "00", // 70 characters: kept
		"":                             "",
	}
	for input, want := range cases {
		assert.Equal(t, want, canonicalHash(input), "input %q", input)
	}
}

func TestParsePaymentHeader(t *testing.T) {
	identity, outcome := parsePaymentHeader(signatureForRaw(" 1220" + strings.ToUpper(testPreparedTx) + " "))
	require.Equal(t, headerReadable, outcome)
	assert.Equal(t, "1220"+testPreparedTx, identity.preparedTxHash)
	assert.Equal(t, testPreparedTx, identity.canonicalHash)
	for _, junk := range []string{"", "not base64!!", "e30=", "bnVsbA=="} {
		_, outcome := parsePaymentHeader(junk)
		assert.Equal(t, headerUnreadable, outcome, "junk %q goes to the SDK as is", junk)
	}
}

func TestDifferentSpellingsOfOneHashAreOnePayment(t *testing.T) {
	f := startMock(t)
	var hits atomic.Int32
	h := newGate(t, f, okHandler(&hits))
	first := do(h, "GET", "/paid", signatureFor(t, h, testPreparedTx))
	require.Equal(t, 200, first.Code)
	replay := do(h, "GET", "/paid", signatureFor(t, h, "1220"+strings.ToUpper(testPreparedTx)))
	assert.Equal(t, 402, replay.Code)
	assert.Equal(t, int32(1), hits.Load())
}

func TestReplayInsideTheDeadlineIsRefusedBeforeVerifyAndRunsNoHandler(t *testing.T) {
	f := startMock(t)
	var hits atomic.Int32
	h := newGate(t, f, okHandler(&hits))
	sig := signatureFor(t, h, testPreparedTx)
	require.Equal(t, 200, do(h, "GET", "/paid", sig).Code)
	verifies, settles := f.verifyCalls.Load(), f.settleCalls.Load()

	w := do(h, "GET", "/paid", sig)
	assert.Equal(t, 402, w.Code)
	assert.JSONEq(t, `{"error":"payment_already_redeemed"}`, w.Body.String())
	receipt := paymentResponse(t, w)
	assert.Equal(t, testUpdateID, receipt["transaction"], "the updateId is in PAYMENT-RESPONSE")
	assert.Equal(t, false, receipt["success"])
	assert.Equal(t, int32(1), hits.Load(), "the handler did not run again")
	assert.Equal(t, verifies, f.verifyCalls.Load(), "refused before /verify")
	assert.Equal(t, settles, f.settleCalls.Load())
	assert.Equal(t, cacheControlNoStore, w.Header().Get(headerCacheControl))
}

func TestConcurrentDuplicatesRunOneHandlerAndOneSettle(t *testing.T) {
	f := startMock(t)
	var hits atomic.Int32
	entered := make(chan struct{})
	release := make(chan struct{})
	h := newGate(t, f, func(w http.ResponseWriter, _ *http.Request) {
		if hits.Add(1) == 1 {
			close(entered)
			<-release
		}
		_, _ = w.Write([]byte(`{"data":42}`))
	})
	sig := signatureFor(t, h, testPreparedTx)

	results := make(chan int, 1)
	go func() { results <- do(h, "GET", "/paid", sig).Code }()
	<-entered

	const duplicates = 20
	var wg sync.WaitGroup
	codes := make([]int, duplicates)
	bodies := make([]string, duplicates)
	for i := 0; i < duplicates; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			w := do(h, "GET", "/paid", sig)
			codes[i], bodies[i] = w.Code, w.Body.String()
			if w.Code == 503 {
				assert.Equal(t, "3", w.Header().Get(headerRetryAfter))
			}
		}()
	}
	wg.Wait()
	close(release)
	assert.Equal(t, 200, <-results)
	for i := range codes {
		assert.Equal(t, 503, codes[i])
		assert.JSONEq(t, `{"error":"payment in progress: retry the same payment"}`, bodies[i])
	}
	assert.Equal(t, int32(1), hits.Load(), "one handler run")
	assert.Equal(t, int32(1), f.settleCalls.Load(), "one settle")
	assert.Equal(t, int32(1), f.verifyCalls.Load(), "duplicates never reach /verify")
}

func TestRacingDuplicatesNeverDeliverTwice(t *testing.T) {
	f := startMock(t)
	var hits atomic.Int32
	h := newGate(t, f, okHandler(&hits))
	sig := signatureFor(t, h, testPreparedTx)
	var wg sync.WaitGroup
	var delivered atomic.Int32
	for i := 0; i < 50; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if do(h, "GET", "/paid", sig).Code == 200 {
				delivered.Add(1)
			}
		}()
	}
	wg.Wait()
	assert.Equal(t, int32(1), delivered.Load())
	assert.Equal(t, int32(1), hits.Load())
}

func TestTheLockIsReleasedWhenTheRequestEnds(t *testing.T) {
	f := startMock(t)
	f.verify = func(n int32, w http.ResponseWriter) {
		if n == 1 {
			verifyInvalid(w, "invalid_exact_canton_expired")
			return
		}
		verifyOK(w)
	}
	h := newGate(t, f, okHandler(new(atomic.Int32)))
	sig := signatureFor(t, h, testPreparedTx)
	assert.Equal(t, 402, do(h, "GET", "/paid", sig).Code)
	assert.Equal(t, 200, do(h, "GET", "/paid", sig).Code, "a refused attempt leaves no lock behind")
}

func TestSettledAndDeliveredRecordsAreWritten(t *testing.T) {
	f := startMock(t)
	store := NewMemoryStore()
	h := newGate(t, f, okHandler(new(atomic.Int32)), func(c *Config) { c.Store = store })
	require.Equal(t, 200, do(h, "GET", "/paid", signatureFor(t, h, "1220"+testPreparedTx)).Code)
	record, found, err := store.Record(context.Background(), testPreparedTx)
	require.NoError(t, err)
	require.True(t, found)
	assert.Equal(t, testUpdateID, record.UpdateID, "keyed by the canonical hash")
	assert.Equal(t, StateSettled, record.State)
	assert.Equal(t, testPayer, record.Payer)
	assert.NotEmpty(t, record.Digest)
	_, delivered, _ := store.Claimant(context.Background(), testUpdateID)
	assert.True(t, delivered)
}

func TestLockTTLIsSizedFromTheRouteAndTheSettleBudget(t *testing.T) {
	f := startMock(t)
	redis := newFakeRedis()
	started := make(chan struct{})
	release := make(chan struct{})
	h := newGate(t, f, func(w http.ResponseWriter, _ *http.Request) {
		close(started)
		<-release
	}, func(c *Config) {
		c.Store = NewRedisStore(redis, "p:")
		c.Timeout = 100 * time.Second
		c.SettleTimeout = 20 * time.Second
		c.SettleCalls = 3
	})
	sig := signatureFor(t, h, testPreparedTx)
	finished := make(chan struct{})
	go func() { do(h, "GET", "/paid", sig); close(finished) }()
	<-started
	redis.mu.Lock()
	ttl := redis.ttls["p:lock:"+testPreparedTx]
	redis.mu.Unlock()
	close(release)
	<-finished
	assert.Equal(t, 120*time.Second+3*20*time.Second+2*retryAfterCap+postVerifyStoreCalls*storeCallTimeout, ttl,
		"the larger of Timeout and the route lifetime, every settle call, the waits and the post-settle Store calls")
}

// A payer who leaves during settle: settled, not claimed; the retry is served once.

func TestPayerLeavesDuringSettleThenRetryIsServedOnce(t *testing.T) {
	f := startMock(t)
	ctx, leave := context.WithCancel(context.Background())
	f.settle = func(n int32, w http.ResponseWriter) {
		if n == 1 {
			leave() // the payer disconnects while /settle is in flight
			time.Sleep(30 * time.Millisecond)
			settleOK(w)
			return
		}
		settleAlreadySettled(w, testUpdateID) // what the facilitator says to a repeat
	}
	var hits atomic.Int32
	store := NewMemoryStore()
	h := newGate(t, f, okHandler(&hits), func(c *Config) { c.Store = store })
	sig := signatureFor(t, h, testPreparedTx)

	doCtx(ctx, h, "GET", "/paid", sig) // the payer is gone: nobody reads this answer
	assert.Equal(t, int32(1), f.settleCalls.Load(), "the detached settle ran to the end")
	record, _, _ := store.Record(context.Background(), testPreparedTx)
	assert.Equal(t, testUpdateID, record.UpdateID, "settled is recorded")
	_, delivered, _ := store.Claimant(context.Background(), testUpdateID)
	assert.False(t, delivered, "but not claimed: nothing was delivered")

	retry := do(h, "GET", "/paid", sig)
	assert.Equal(t, 200, retry.Code, "the retry of the same signature is served once")
	assert.Equal(t, testUpdateID, paymentResponse(t, retry)["transaction"])
	assert.Equal(t, int32(2), hits.Load())

	third := do(h, "GET", "/paid", sig)
	assert.Equal(t, 402, third.Code)
	assert.JSONEq(t, `{"error":"payment_already_redeemed"}`, third.Body.String())
	assert.Equal(t, int32(2), hits.Load())
}

// leavingHandler answers 200; while leave holds a cancel func, the payer leaves
// as the handler runs.
func leavingHandler(hits *atomic.Int32, leave *atomic.Value) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		if cancel, ok := leave.Load().(context.CancelFunc); ok && cancel != nil {
			cancel()
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"data":42}`))
	}
}

// resendAndLeave sends the payment n times, each time leaving while the handler runs.
func resendAndLeave(h http.Handler, sig string, leave *atomic.Value, n int) {
	for i := 0; i < n; i++ {
		ctx, cancel := context.WithCancel(context.Background())
		leave.Store(cancel)
		doCtx(ctx, h, "GET", "/paid", sig)
		cancel()
	}
	leave.Store(context.CancelFunc(nil))
}

// assertRunsSpent checks the final answer once a payment's runs are spent: 402,
// no offer, no Retry-After. An empty updateID means nothing was charged.
func assertRunsSpent(t *testing.T, w *httptest.ResponseRecorder, updateID string, charged bool) {
	t.Helper()
	assert.Equal(t, 402, w.Code)
	message := msgRunsSpentUncharged
	if charged {
		message = msgRunsSpent
	}
	body, _ := json.Marshal(map[string]string{"error": "payment_already_redeemed", "message": message})
	assert.JSONEq(t, string(body), w.Body.String())
	receipt := paymentResponse(t, w)
	assert.Equal(t, errReasonAlreadyRedeemed, receipt["errorReason"])
	assert.Equal(t, updateID, receipt["transaction"])
	assert.Empty(t, w.Header().Get(headerPaymentRequired))
	assert.Empty(t, w.Header().Get(headerRetryAfter))
}

// The payment is not bound to the request: one settled payment buys three
// handler runs at most, whatever its resends do.
func TestResendsOfASettledPaymentThatLeaveMidHandlerRunItThreeTimesAtMost(t *testing.T) {
	f := startMock(t)
	first, leaveFirst := context.WithCancel(context.Background())
	f.settle = func(n int32, w http.ResponseWriter) {
		if n == 1 {
			leaveFirst()
			time.Sleep(30 * time.Millisecond)
			settleOK(w)
			return
		}
		settleAlreadySettled(w, testUpdateID)
	}
	var hits atomic.Int32
	var leave atomic.Value
	h := newGate(t, f, leavingHandler(&hits, &leave))
	sig := signatureFor(t, h, testPreparedTx)

	doCtx(first, h, "GET", "/paid", sig) // settled, the payer gone: the delivery is withheld
	resendAndLeave(h, sig, &leave, 5)
	assert.Equal(t, int32(3), hits.Load())

	assertRunsSpent(t, do(h, "GET", "/paid", sig), testUpdateID, true)
	assert.Equal(t, int32(3), hits.Load())
	assert.Equal(t, int32(1), f.verifyCalls.Load())
	assert.Equal(t, int32(1), f.settleCalls.Load())
}

// Nothing is charged while the payer leaves before settle, and the same
// signature passes /verify again: the runs are counted all the same.
func TestResendsOfAnUnsettledPaymentThatLeaveMidHandlerRunItThreeTimesAtMost(t *testing.T) {
	f := startMock(t)
	var hits atomic.Int32
	var leave atomic.Value
	h := newGate(t, f, leavingHandler(&hits, &leave))
	sig := signatureFor(t, h, testPreparedTx)
	resendAndLeave(h, sig, &leave, 5)
	assert.Equal(t, int32(3), hits.Load())
	assert.Equal(t, int32(0), f.settleCalls.Load())
	assertRunsSpent(t, do(h, "GET", "/paid", sig), "", false)
	assert.Equal(t, int32(3), hits.Load())
}

// /settle committed but every answer was lost: each retry asks /settle again
// with the same bytes before the handler runs, so the outcome is learned and
// the runs are counted.
func TestTheRetryOfAnUnknownOutcomeAsksSettleBeforeTheHandler(t *testing.T) {
	f := startMock(t)
	var committed atomic.Bool
	f.settle = func(_ int32, w http.ResponseWriter) {
		if !committed.Load() {
			settlePending(w, "") // the submission commits, the answer stays pending
			return
		}
		settleAlreadySettled(w, testUpdateID)
	}
	var hits atomic.Int32
	var leave atomic.Value
	h := newGate(t, f, leavingHandler(&hits, &leave), func(c *Config) { c.SettleCalls = 2 })
	sig := signatureFor(t, h, testPreparedTx)
	require.Equal(t, 503, do(h, "GET", "/paid", sig).Code)
	settles := f.settleCalls.Load()
	committed.Store(true)

	resendAndLeave(h, sig, &leave, 4)
	assert.Equal(t, int32(3), hits.Load())
	assert.Equal(t, settles+1, f.settleCalls.Load(), "asked once, then recorded as settled")
	assertRunsSpent(t, do(h, "GET", "/paid", sig), testUpdateID, true)
	assert.Equal(t, int32(3), hits.Load())
}

func TestAPayerGoneBeforeTheHandlerStillLearnsTheOutcomeAndSpendsNoRun(t *testing.T) {
	f := startMock(t)
	var committed atomic.Bool
	gone, leave := context.WithCancel(context.Background())
	f.settle = func(_ int32, w http.ResponseWriter) {
		if !committed.Load() {
			settlePending(w, "")
			return
		}
		leave() // the payer leaves while /settle is asked
		settleAlreadySettled(w, testUpdateID)
	}
	var hits atomic.Int32
	h := newGate(t, f, okHandler(&hits), func(c *Config) { c.SettleCalls = 2 })
	sig := signatureFor(t, h, testPreparedTx)
	require.Equal(t, 503, do(h, "GET", "/paid", sig).Code)
	settles := f.settleCalls.Load()
	committed.Store(true)

	assert.Equal(t, 503, doCtx(gone, h, "GET", "/paid", sig).Code)
	assert.Equal(t, settles+1, f.settleCalls.Load(), "asked although the payer left")
	assert.Equal(t, int32(1), hits.Load(), "nothing ran for a payer who was gone")
	assert.Equal(t, 200, do(h, "GET", "/paid", sig).Code)
	assert.Equal(t, int32(2), hits.Load())
	assert.Equal(t, settles+1, f.settleCalls.Load())
}

func TestAPayerGoneBeforeTheHandlerSpendsNoRun(t *testing.T) {
	f := startMock(t)
	first, leaveFirst := context.WithCancel(context.Background())
	f.settle = func(n int32, w http.ResponseWriter) {
		if n == 1 {
			leaveFirst()
			settleOK(w)
			return
		}
		settleAlreadySettled(w, testUpdateID)
	}
	var hits atomic.Int32
	h := newGate(t, f, okHandler(&hits))
	sig := signatureFor(t, h, testPreparedTx)
	doCtx(first, h, "GET", "/paid", sig) // settled, the payer gone: the delivery is withheld
	for i := 0; i < 3; i++ {
		gone, leave := context.WithCancel(context.Background())
		leave()
		assert.Equal(t, 503, doCtx(gone, h, "GET", "/paid", sig).Code)
	}
	assert.Equal(t, int32(1), hits.Load(), "nothing ran for a payer who was gone")
	assert.Equal(t, 200, do(h, "GET", "/paid", sig).Code)
	assert.Equal(t, int32(2), hits.Load())
}

// answersInTurn answers each run with the next status of statuses.
func answersInTurn(hits *atomic.Int32, statuses ...int) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		status := statuses[min(int(hits.Add(1)), len(statuses))-1]
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(`{"data":42}`))
	}
}

func TestA429FromTheMerchantDoesNotSpendARun(t *testing.T) {
	f := startMock(t)
	var hits atomic.Int32
	h := newGate(t, f, answersInTurn(&hits, 429, 429, 429, 429, 502, 502, 502, 200))
	sig := signatureFor(t, h, testPreparedTx)
	var codes []int
	for i := 0; i < 8; i++ {
		codes = append(codes, do(h, "GET", "/paid", sig).Code)
	}
	assert.Equal(t, []int{429, 429, 429, 429, 502, 502, 502, 402}, codes, "the 429s spent nothing; the 502s spent all")
	assert.Equal(t, int32(7), hits.Load())
}

func TestA429OnTheRetryOfAWithheldPaymentIs503AndSpendsNoRun(t *testing.T) {
	f := startMock(t)
	first, leaveFirst := context.WithCancel(context.Background())
	f.settle = func(n int32, w http.ResponseWriter) {
		if n == 1 {
			leaveFirst()
			settleOK(w)
			return
		}
		settleAlreadySettled(w, testUpdateID)
	}
	var hits atomic.Int32
	h := newGate(t, f, answersInTurn(&hits, 200, 429, 429, 429, 429, 502, 502, 200))
	sig := signatureFor(t, h, testPreparedTx)
	doCtx(first, h, "GET", "/paid", sig) // run 1: settled, the payer gone: withheld
	var codes []int
	for i := 0; i < 5; i++ {
		codes = append(codes, do(h, "GET", "/paid", sig).Code) // the 429s, then run 2
	}
	assert.Equal(t, []int{503, 503, 503, 503, 503}, codes)
	assertRunsSpent(t, do(h, "GET", "/paid", sig), testUpdateID, true) // run 3: no run is left for a retry
	assertRunsSpent(t, do(h, "GET", "/paid", sig), testUpdateID, true)
	assert.Equal(t, int32(7), hits.Load())
}

// Two upstream failures, then the third run settles with an unknown outcome: no
// run is left, so the payer is not told to retry.
func TestTheAnswerOnTheLastRunIsTheFinalOne(t *testing.T) {
	f := startMock(t)
	var committed atomic.Bool
	f.settle = func(_ int32, w http.ResponseWriter) {
		if !committed.Load() {
			settlePending(w, "")
			return
		}
		settleAlreadySettled(w, testUpdateID)
	}
	var hits atomic.Int32
	h := newGate(t, f, answersInTurn(&hits, 502, 502, 200), func(c *Config) { c.SettleCalls = 2 })
	sig := signatureFor(t, h, testPreparedTx)
	assert.Equal(t, 502, do(h, "GET", "/paid", sig).Code)
	assert.Equal(t, 502, do(h, "GET", "/paid", sig).Code)
	assertRunsSpent(t, do(h, "GET", "/paid", sig), "", true)
	committed.Store(true)
	assertRunsSpent(t, do(h, "GET", "/paid", sig), testUpdateID, true)
	assert.Equal(t, int32(3), hits.Load())
}

func TestTwoGatesOnOneRedisShareTheRuns(t *testing.T) {
	f := startMock(t)
	redis := newFakeRedis()
	var hits atomic.Int32
	shared := func(c *Config) { c.Store = NewRedisStore(redis, "x:") }
	a := newGate(t, f, answersInTurn(&hits, 502), shared)
	b := newGate(t, f, answersInTurn(&hits, 502), shared)
	sig := signatureFor(t, a, testPreparedTx)
	var codes []int
	for _, h := range []http.Handler{a, b, a, b, a} {
		codes = append(codes, do(h, "GET", "/paid", sig).Code)
	}
	assert.Equal(t, []int{502, 502, 502, 402, 402}, codes)
	assert.Equal(t, int32(3), hits.Load())
}

func TestARunLivesTheLongestPaymentDeadlineUntilThePaymentIsRecorded(t *testing.T) {
	f := startMock(t)
	redis := newFakeRedis()
	var hits atomic.Int32
	h := newGate(t, f, answersInTurn(&hits, 404, 200), func(c *Config) { c.Store = NewRedisStore(redis, "x:") })
	unpaid := signatureFor(t, h, testPreparedTx)
	paid := signatureFor(t, h, strings.Repeat("cd", 32))
	assert.Equal(t, 404, do(h, "GET", "/paid", unpaid).Code) // verified, never charged
	assert.Equal(t, 200, do(h, "GET", "/paid", paid).Code)
	budget := 120*time.Second + 4*65*time.Second + 3*retryAfterCap + postVerifyStoreCalls*storeCallTimeout
	short := time.Hour + budget
	redis.mu.Lock()
	defer redis.mu.Unlock()
	assert.Equal(t, short, redis.ttls["x:claimed:"+runKey(testPreparedTx, 1)], "the longest deadline plus the request budget")
	assert.Equal(t, recordTTL, redis.ttls["x:claimed:"+runKey(strings.Repeat("cd", 32), 1)], "kept with the record")
}

func TestRunsOfPaymentsNeverChargedFreeTheMemoryStoreWhenTheyLapse(t *testing.T) {
	f := startMock(t)
	clock := newClock()
	store := NewMemoryStore(WithMaxEntries(30), withClock(clock.Now))
	var hits atomic.Int32
	h := newGate(t, f, func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.URL.Query().Get("id") == "missing" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		_, _ = w.Write([]byte(`{"data":42}`))
	}, func(c *Config) { c.Store = store })
	codes := map[int]int{}
	for i := 1; i <= 30; i++ {
		codes[do(h, "GET", "/paid?id=missing", signatureFor(t, h, fmt.Sprintf("%064x", i))).Code]++
	}
	assert.Equal(t, map[int]int{404: 27, 503: 3}, codes, "lock, run, record and claim per payment")
	assert.Equal(t, int32(0), f.settleCalls.Load())
	clock.Advance(time.Hour + RequestBudget(Config{Routes: testRoutes()}))
	assert.Equal(t, 200, do(h, "GET", "/paid", signatureFor(t, h, fmt.Sprintf("%064x", 999))).Code, "the runs lapsed")
}

// The payer sets the deadline, and a facilitator accepts one up to an hour ahead
// whatever the route asks: the runs must outlive it.
func TestAShortRouteKeepsTheRunsWhileALongerPaymentDeadlineStillVerifies(t *testing.T) {
	f := startMock(t)
	clock := newClock()
	var hits atomic.Int32
	h := newGate(t, f, answersInTurn(&hits, 502), func(c *Config) {
		c.Store = NewMemoryStore(withClock(clock.Now))
		route := c.Routes["GET /paid"]
		route.ExecuteBeforeSeconds = 60
		c.Routes = map[string]Route{"GET /paid": route}
	})
	sig := signatureFor(t, h, testPreparedTx)
	var codes []int
	for i := 0; i < 4; i++ {
		codes = append(codes, do(h, "GET", "/paid", sig).Code)
	}
	clock.Advance(time.Hour - time.Second) // a payment signed with an hour's deadline still verifies
	for i := 0; i < 4; i++ {
		codes = append(codes, do(h, "GET", "/paid", sig).Code)
	}
	assert.Equal(t, []int{502, 502, 502, 402, 402, 402, 402, 402}, codes)
	assert.Equal(t, int32(3), hits.Load())
}

// Run 1 is taken before the record is written: it is kept with the record, so
// it cannot come back while the record lives.
func TestTheRunsOfARecordedPaymentLapseWithItsRecord(t *testing.T) {
	f := startMock(t)
	clock := newClock()
	first, leaveFirst := context.WithCancel(context.Background())
	f.settle = func(n int32, w http.ResponseWriter) {
		if n == 1 {
			leaveFirst()
			settleOK(w)
			return
		}
		settleAlreadySettled(w, testUpdateID)
	}
	var hits atomic.Int32
	var leave atomic.Value
	h := newGate(t, f, func(w http.ResponseWriter, r *http.Request) {
		if hits.Load() == 0 {
			clock.Advance(2 * time.Minute) // the first run takes two minutes
		}
		leavingHandler(&hits, &leave)(w, r)
	}, func(c *Config) { c.Store = NewMemoryStore(withClock(clock.Now)) })
	sig := signatureFor(t, h, testPreparedTx)
	doCtx(first, h, "GET", "/paid", sig) // run 1: settled, the payer gone: withheld
	resendAndLeave(h, sig, &leave, 2)    // runs 2 and 3
	assertRunsSpent(t, do(h, "GET", "/paid", sig), testUpdateID, true)
	clock.Advance(recordTTL - time.Minute)
	assertRunsSpent(t, do(h, "GET", "/paid", sig), testUpdateID, true)
	assert.Equal(t, int32(3), hits.Load())
}

func TestSettledButUndeliveredIsServedAfterTheDeadlineWithoutVerify(t *testing.T) {
	f := startMock(t)
	ctx, leave := context.WithCancel(context.Background())
	f.settle = func(n int32, w http.ResponseWriter) {
		if n == 1 {
			leave()
			time.Sleep(20 * time.Millisecond)
			settleOK(w)
			return
		}
		settleAlreadySettled(w, testUpdateID)
	}
	var hits atomic.Int32
	h := newGate(t, f, okHandler(&hits))
	sig := signatureFor(t, h, testPreparedTx)
	doCtx(ctx, h, "GET", "/paid", sig)

	// Ten seconds past the deadline /verify says expired.
	f.verify = func(_ int32, w http.ResponseWriter) { verifyInvalid(w, "invalid_exact_canton_expired") }
	verifies := f.verifyCalls.Load()
	w := do(h, "GET", "/paid", sig)
	assert.Equal(t, 200, w.Code, "paid for, so served once even after the deadline")
	assert.Equal(t, verifies, f.verifyCalls.Load(), "/verify is skipped for a payment this merchant saw settle")
	assert.Equal(t, int32(2), hits.Load())
	assert.Equal(t, 402, do(h, "GET", "/paid", sig).Code)
}

func TestConcurrentRetriesOfASettledButUndeliveredPaymentServeOnce(t *testing.T) {
	f := startMock(t)
	ctx, leave := context.WithCancel(context.Background())
	f.settle = func(n int32, w http.ResponseWriter) {
		if n == 1 {
			leave()
			settleOK(w)
			return
		}
		settleAlreadySettled(w, testUpdateID)
	}
	var hits atomic.Int32
	h := newGate(t, f, okHandler(&hits))
	sig := signatureFor(t, h, testPreparedTx)
	doCtx(ctx, h, "GET", "/paid", sig)
	hits.Store(0)

	var wg sync.WaitGroup
	var served atomic.Int32
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if do(h, "GET", "/paid", sig).Code == 200 {
				served.Add(1)
			}
		}()
	}
	wg.Wait()
	assert.Equal(t, int32(1), served.Load())
	assert.Equal(t, int32(1), hits.Load(), "one handler run for the retry")
}

// already_settled from the facilitator (the lost-answer case).

func TestAlreadySettledIsDeliveredOnceWithTheOriginalUpdateID(t *testing.T) {
	f := startMock(t)
	f.settle = func(_ int32, w http.ResponseWriter) { settleAlreadySettled(w, "1220original") }
	var hits atomic.Int32
	h := newGate(t, f, okHandler(&hits))
	sig := signatureFor(t, h, testPreparedTx)
	w := do(h, "GET", "/paid", sig)
	assert.Equal(t, 200, w.Code)
	receipt := paymentResponse(t, w)
	assert.Equal(t, true, receipt["success"])
	assert.Equal(t, "1220original", receipt["transaction"])
	assert.Equal(t, testPayer, receipt["payer"])
	assert.JSONEq(t, `{"data":42}`, w.Body.String())

	replay := do(h, "GET", "/paid", sig)
	assert.Equal(t, 402, replay.Code)
	assert.JSONEq(t, `{"error":"payment_already_redeemed"}`, replay.Body.String())
	assert.Equal(t, int32(1), hits.Load())
}

func TestAfterALostAnswerTheRetryDeliversOnce(t *testing.T) {
	// The first /settle committed but its answer was lost (bodyless 502 until
	// the budget ran out); the payer's retry meets already_settled.
	f := startMock(t)
	f.settle = func(n int32, w http.ResponseWriter) {
		if n <= 4 {
			w.WriteHeader(502)
			return
		}
		settleAlreadySettled(w, testUpdateID)
	}
	var hits atomic.Int32
	h := newGate(t, f, okHandler(&hits))
	sig := signatureFor(t, h, testPreparedTx)
	first := do(h, "GET", "/paid", sig)
	require.Equal(t, 503, first.Code)
	assert.NotContains(t, first.Body.String(), "data")
	second := do(h, "GET", "/paid", sig)
	assert.Equal(t, 200, second.Code)
	assert.Equal(t, testUpdateID, paymentResponse(t, second)["transaction"])
	assert.Equal(t, 402, do(h, "GET", "/paid", sig).Code)
}

func TestAlreadySettledWithoutATransactionIsNotDelivered(t *testing.T) {
	f := startMock(t)
	f.settle = func(_ int32, w http.ResponseWriter) { settleAlreadySettled(w, "") }
	h := newGate(t, f, okHandler(new(atomic.Int32)))
	w := do(h, "GET", "/paid", signatureFor(t, h, testPreparedTx))
	assert.Equal(t, 402, w.Code)
	assert.NotContains(t, w.Body.String(), "data")
}

func TestAlreadySettledWhoseUpdateIDWasClaimedStays402Redeemed(t *testing.T) {
	f := startMock(t)
	f.settle = func(_ int32, w http.ResponseWriter) { settleAlreadySettled(w, testUpdateID) }
	store := NewMemoryStore()
	_, _ = store.Claim(context.Background(), testUpdateID, "other-instance", recordTTL)
	_ = store.MarkDelivered(context.Background(), testUpdateID, "other-instance", recordTTL) // another instance served it
	var hits atomic.Int32
	h := newGate(t, f, okHandler(&hits), func(c *Config) { c.Store = store })
	w := do(h, "GET", "/paid", signatureFor(t, h, testPreparedTx))
	assert.Equal(t, 402, w.Code)
	assert.JSONEq(t, `{"error":"payment_already_redeemed"}`, w.Body.String())
	assert.Equal(t, testUpdateID, paymentResponse(t, w)["transaction"])
	assert.NotContains(t, w.Body.String(), "data")
}

func TestSuccessWhoseUpdateIDWasAlreadyClaimedIsAborted(t *testing.T) {
	f := startMock(t)
	store := NewMemoryStore()
	_, _ = store.Claim(context.Background(), testUpdateID, "other-instance", recordTTL)
	_ = store.MarkDelivered(context.Background(), testUpdateID, "other-instance", recordTTL)
	h := newGate(t, f, okHandler(new(atomic.Int32)), func(c *Config) { c.Store = store })
	w := do(h, "GET", "/paid", signatureFor(t, h, testPreparedTx))
	assert.Equal(t, 402, w.Code)
	assert.JSONEq(t, `{"error":"payment_already_redeemed"}`, w.Body.String())
}

func TestSuccessWithoutATransactionIsNotDelivered(t *testing.T) {
	f := startMock(t)
	f.settle = func(_ int32, w http.ResponseWriter) {
		reply(w, 200, map[string]any{"success": true, "transaction": "", "network": testNetworkName})
	}
	h := newGate(t, f, okHandler(new(atomic.Int32)))
	w := do(h, "GET", "/paid", signatureFor(t, h, testPreparedTx))
	assert.Equal(t, 503, w.Code, "money may have moved: unknown, not refused")
	assert.NotContains(t, w.Body.String(), "data")
}

// Store failures: never deliver without a recorded claim.

func TestStoreFailuresNeverDeliverWithoutAClaim(t *testing.T) {
	for _, operation := range []string{"putSettled", "claim"} {
		t.Run(operation, func(t *testing.T) {
			f := startMock(t)
			store := newFaultyStore(NewMemoryStore())
			store.breakOp(operation, true)
			logger, logs := capturingLogger()
			var hits atomic.Int32
			h := newGate(t, f, okHandler(&hits), func(c *Config) { c.Store = store; c.Logger = logger })
			w := do(h, "GET", "/paid", signatureFor(t, h, testPreparedTx))
			assert.Equal(t, 503, w.Code)
			assert.Equal(t, "3", w.Header().Get(headerRetryAfter))
			assert.JSONEq(t, `{"error":"payment outcome unknown: do NOT pay again; retry the same payment"}`, w.Body.String())
			receipt := paymentResponse(t, w)
			assert.Equal(t, testUpdateID, receipt["transaction"], "the updateId is in PAYMENT-RESPONSE")
			assert.Equal(t, false, receipt["success"])
			assert.NotContains(t, w.Body.String(), "data")
			assert.True(t, logsContain(logs, "level=ERROR", "updateId="+testUpdateID))
		})
	}
}

func TestStoreFailureOnAlreadySettledRecoveryIs503(t *testing.T) {
	for _, operation := range []string{"putSettled", "claim"} {
		t.Run(operation, func(t *testing.T) {
			f := startMock(t)
			f.settle = func(_ int32, w http.ResponseWriter) { settleAlreadySettled(w, testUpdateID) }
			store := newFaultyStore(NewMemoryStore())
			store.breakOp(operation, true)
			h := newGate(t, f, okHandler(new(atomic.Int32)), func(c *Config) { c.Store = store })
			w := do(h, "GET", "/paid", signatureFor(t, h, testPreparedTx))
			assert.Equal(t, 503, w.Code)
			assert.NotContains(t, w.Body.String(), "data")
			assert.Equal(t, testUpdateID, paymentResponse(t, w)["transaction"])
		})
	}
}

func TestStoreDownBeforeVerifyIs503AndNothingIsSettled(t *testing.T) {
	for _, operation := range []string{"lock", "record", "claimant"} {
		t.Run(operation, func(t *testing.T) {
			f := startMock(t)
			store := newFaultyStore(NewMemoryStore())
			var hits atomic.Int32
			h := newGate(t, f, okHandler(&hits), func(c *Config) { c.Store = store })
			sig := signatureFor(t, h, testPreparedTx)
			if operation == "claimant" { // only read once a settled record exists
				_ = store.Store.PutRecord(context.Background(), testPreparedTx, Record{State: StateSettled, UpdateID: testUpdateID, Digest: "d"}, recordTTL)
			}
			store.breakOp(operation, true)
			w := do(h, "GET", "/paid", sig)
			assert.Equal(t, 503, w.Code)
			assert.JSONEq(t, `{"error":"payment state unavailable: do NOT pay again; retry the same payment"}`, w.Body.String())
			assert.Equal(t, int32(0), hits.Load())
			assert.Equal(t, int32(0), f.settleCalls.Load())
		})
	}
}

// Two instances sharing Redis: the second refuses what the first delivered.

func TestTwoInstancesShareOneDeliveryThroughRedis(t *testing.T) {
	f := startMock(t)
	redis := newFakeRedis()
	var hitsA, hitsB atomic.Int32
	shared := func(c *Config) { c.Store = NewRedisStore(redis, "x402:") }
	a := newGate(t, f, okHandler(&hitsA), shared)
	b := newGate(t, f, okHandler(&hitsB), shared)
	sig := signatureFor(t, a, testPreparedTx)
	assert.Equal(t, 200, do(a, "GET", "/paid", sig).Code)
	w := do(b, "GET", "/paid", sig)
	assert.Equal(t, 402, w.Code)
	assert.JSONEq(t, `{"error":"payment_already_redeemed"}`, w.Body.String())
	assert.Equal(t, int32(0), hitsB.Load())
	assert.Equal(t, int32(1), f.settleCalls.Load())
}

func TestRedisOutageBeforeVerifyIs503(t *testing.T) {
	f := startMock(t)
	redis := newFakeRedis()
	h := newGate(t, f, okHandler(new(atomic.Int32)), func(c *Config) { c.Store = NewRedisStore(redis, "") })
	sig := signatureFor(t, h, testPreparedTx)
	redis.fail(true)
	w := do(h, "GET", "/paid", sig)
	assert.Equal(t, 503, w.Code)
	assert.Equal(t, int32(0), f.settleCalls.Load())
}

// A header that does not parse goes to the SDK as is.

func TestUnparsableHeaderGoesToTheSDK(t *testing.T) {
	f := startMock(t)
	var hits atomic.Int32
	h := newGate(t, f, okHandler(&hits))
	w := do(h, "GET", "/paid", "this is not a payment")
	assert.Equal(t, 400, w.Code, "the SDK's own answer to a header it cannot read")
	assert.Contains(t, w.Body.String(), "invalid_payload", "the SDK's code, not the gate's")
	assert.NotContains(t, w.Body.String(), "preparedTxHash")
	assert.Equal(t, int32(0), hits.Load())
	assert.Equal(t, int32(0), f.settleCalls.Load())
}
