package server

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// since is what the buffer holds after id.
func (e *eventHub) since(id int64) []recordingEvent { return e.replay(id).Events }

func TestEventHubKeepsRecentEvents(t *testing.T) {
	fixed := time.Date(2026, 12, 1, 12, 0, 0, 0, time.FixedZone("CET", 3600))
	hub := newEventHub(func() time.Time { return fixed }, 3)
	start := int64(3 * eventIDsPerRun)
	assert.Equal(t, start, hub.lastID())
	assert.Equal(t, []recordingEvent{}, hub.since(0))

	id, wake := hub.subscribe()
	first := hub.publish(eventRecordingAdded, recordingEventTarget{ID: 1})
	assert.Equal(t, start+1, first.ID)
	assert.Equal(t, fixed.UTC(), first.At)
	<-wake
	assert.Equal(t, []recordingEvent{first}, hub.since(start))

	// A subscriber that does not read is woken once and blocks nothing.
	for range 40 {
		hub.publish(eventRecordingSaved, recordingEventTarget{ID: 1})
	}
	assert.Len(t, wake, 1)
	missed := hub.replay(first.ID)
	assert.False(t, missed.Gap, "the buffer still holds everything after the cursor")
	assert.Len(t, missed.Events, 40)
	hub.unsubscribe(id)

	// Past the replay buffer the loss is reported.
	for range eventReplaySize {
		hub.publish(eventRecordingSaved, recordingEventTarget{ID: 2})
	}
	assert.Len(t, hub.since(0), eventReplaySize, "the replay buffer is bounded")
	assert.False(t, hub.replay(0).Gap, "asking for what is kept is no gap")
	assert.Equal(t, start+241, hub.lastID())
	missed = hub.replay(first.ID)
	assert.True(t, missed.Gap)
	assert.Equal(t, start+41, missed.From)
	assert.Len(t, missed.Events, eventReplaySize)
	assert.False(t, hub.replay(start+41).Gap, "nothing after the newest dropped one is lost")
	assert.Equal(t, []recordingEvent{}, hub.since(start+241))
	assert.Len(t, hub.since(start+239), 2)
	assert.True(t, hub.replay(start+1000).Gap, "an id this run never gave")
}

// Events do not survive a restart, but a cursor from before it is told so
// and is not taken for one that is ahead, also when the clock went back.
func TestEventCursorsAcrossARestart(t *testing.T) {
	repo := newTestRepo(t)
	runs := func() int64 {
		n, err := repo.NextCounter(t.Context(), eventEpochCounter)
		require.NoError(t, err)
		return n
	}
	started := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	old := newEventHub(func() time.Time { return started }, runs())
	// Many events in the first run, more than a clock-based numbering left
	// room for in the second before it.
	var cursor int64
	for i := range 5000 {
		cursor = old.publish(eventRecordingAdded, recordingEventTarget{ID: int64(i)}).ID
	}

	hub := newEventHub(func() time.Time { return started.Add(-time.Hour) }, runs())
	missed := hub.replay(cursor)
	assert.True(t, missed.Gap)
	assert.Empty(t, missed.Events)
	next := hub.publish(eventRecordingAdded, recordingEventTarget{ID: 2})
	assert.Greater(t, next.ID, cursor)
	missed = hub.replay(cursor)
	assert.True(t, missed.Gap)
	assert.Equal(t, []recordingEvent{next}, missed.Events)

	// A cursor from the old, clock-numbered ids is ahead of every run's.
	assert.True(t, hub.replay(started.UnixMilli()*1000).Gap)
}

// Every event is seen exactly once by a client that polls while events are
// published: the cursor never passes one it did not return.
func TestEventCursorsWhilePublishing(t *testing.T) {
	hub := newEventHub(time.Now, 1)
	cursor := hub.lastID()
	const total = eventReplaySize
	done := make(chan struct{})
	go func() {
		defer close(done)
		for range total {
			hub.publish(eventRecordingAdded, recordingEventTarget{ID: 1})
		}
	}()
	seen := 0
	for finished := false; !finished; {
		select {
		case <-done:
			finished = true
		default:
		}
		replay := hub.replay(cursor)
		require.False(t, replay.Gap)
		for _, evt := range replay.Events {
			require.Equal(t, cursor+1, evt.ID)
			cursor = evt.ID
			seen++
		}
		require.Equal(t, replay.Last, cursor)
	}
	assert.Equal(t, total, seen)
}

func TestRecordingWatcherPublishesChanges(t *testing.T) {
	a := newAgentHarness(t, "public")
	hub := newEventHub(time.Now, 1)
	w := &recordingWatcher{repo: a.repo, hub: hub, links: a.h.eventLinks}

	kept := a.store(Operation{MissionName: "Kept", Filename: "kept", Date: "2026-01-01", ConversionStatus: ConversionStatusCompleted})
	gone := a.store(Operation{MissionName: "Gone", Filename: "gone", Date: "2026-01-01", ConversionStatus: ConversionStatusCompleted})
	live := a.store(Operation{MissionName: "Live", Filename: "live", Date: "2026-01-02", ConversionStatus: ConversionStatusStreaming})
	require.NoError(t, w.poll(t.Context()))
	assert.Empty(t, hub.since(0), "the first look only remembers")

	require.NoError(t, a.repo.UpdateConversionStatus(t.Context(), live.ID, ConversionStatusPending))
	require.NoError(t, a.repo.Delete(t.Context(), gone.ID))
	uploaded := a.store(Operation{MissionName: "Upload", Filename: "upload", WorldName: "altis", Date: "2026-01-03", ConversionStatus: ConversionStatusPending})
	streamed := a.store(Operation{MissionName: "Stream", Filename: "stream", Date: "2026-01-03", ConversionStatus: ConversionStatusStreaming})
	broken := a.store(Operation{MissionName: "Broken", Filename: "broken", Date: "2026-01-03", StorageFormat: "protobuf", ConversionStatus: ConversionStatusFailed})
	done := a.store(Operation{MissionName: "Done", Filename: "done", Date: "2026-01-03", ConversionStatus: ConversionStatusCompleted})
	// An upload is stored before its row is listed; its conversion failed
	// before this look. It was saved all the same.
	unconverted := a.store(Operation{MissionName: "Unconverted", Filename: "unconverted", Date: "2026-01-03", StorageFormat: "json", ConversionStatus: ConversionStatusFailed})
	require.NoError(t, w.poll(t.Context()))

	type seen struct {
		Type string
		ID   int64
	}
	var got []seen
	for _, evt := range hub.since(0) {
		got = append(got, seen{evt.Type, evt.Recording.ID})
	}
	assert.Equal(t, []seen{
		{eventRecordingDeleted, gone.ID},
		{eventRecordingSaved, live.ID},
		{eventRecordingAdded, uploaded.ID}, {eventRecordingSaved, uploaded.ID},
		{eventRecordingAdded, streamed.ID},
		{eventRecordingAdded, broken.ID}, {eventRecordingFailed, broken.ID},
		{eventRecordingAdded, done.ID}, {eventRecordingSaved, done.ID}, {eventRecordingCompleted, done.ID},
		{eventRecordingAdded, unconverted.ID}, {eventRecordingSaved, unconverted.ID}, {eventRecordingFailed, unconverted.ID},
	}, got)
	upload := hub.since(0)[2].Recording
	assert.Equal(t, "Upload", upload.MissionName)
	assert.Equal(t, "altis", upload.WorldName)
	assert.Equal(t, "/ocap/recording/"+idOf(uploaded)+"/upload", upload.Links["playback"])

	last := hub.lastID()
	require.NoError(t, a.repo.UpdateConversionStatus(t.Context(), uploaded.ID, ConversionStatusCompleted))
	require.NoError(t, a.repo.UpdateConversionStatus(t.Context(), kept.ID, ConversionStatusFailed))
	// A stream saved as JSON whose conversion failed before the next look
	// was saved; one that failed as native was not.
	require.NoError(t, a.repo.UpdateStorageFormat(t.Context(), streamed.ID, "json"))
	require.NoError(t, a.repo.UpdateConversionStatus(t.Context(), streamed.ID, ConversionStatusFailed))
	// A retried upload is not saved again.
	require.NoError(t, a.repo.UpdateConversionStatus(t.Context(), unconverted.ID, ConversionStatusPending))
	require.NoError(t, w.poll(t.Context()))
	got = nil
	for _, evt := range hub.since(last) {
		got = append(got, seen{evt.Type, evt.Recording.ID})
	}
	assert.Equal(t, []seen{{eventRecordingFailed, kept.ID}, {eventRecordingCompleted, uploaded.ID},
		{eventRecordingSaved, streamed.ID}, {eventRecordingFailed, streamed.ID}}, got)

	last = hub.lastID()
	require.NoError(t, w.poll(t.Context()))
	assert.Equal(t, hub.lastID(), last, "nothing changed, nothing published")

	// A recording that could be played as JSON stays completed while it is
	// converted. That it has been is still an event, once.
	ready := a.store(Operation{MissionName: "Ready", Filename: "ready", Date: "2026-01-04", StorageFormat: "json", ConversionStatus: ConversionStatusCompleted})
	require.NoError(t, w.poll(t.Context()))
	last = hub.lastID()
	require.NoError(t, a.repo.UpdateStorageFormat(t.Context(), ready.ID, "protobuf"))
	require.NoError(t, w.poll(t.Context()))
	require.NoError(t, w.poll(t.Context()))
	converted := hub.since(last)
	require.Len(t, converted, 1)
	assert.Equal(t, seen{eventRecordingCompleted, ready.ID}, seen{converted[0].Type, converted[0].Recording.ID})

	breakQueries(t, a.repo, `CREATE TEMP VIEW operations AS SELECT 1 AS x`)
	require.Error(t, w.poll(t.Context()))
	_, err := a.repo.RecordingStates(t.Context())
	require.Error(t, err)
}

func TestRecordingStatesScanFailure(t *testing.T) {
	repo := newTestRepo(t)
	breakQueries(t, repo, `CREATE TEMP VIEW operations AS SELECT 'x' AS id, '' AS filename, '' AS mission_name, '' AS world_name,
		'' AS tag, '' AS date, '' AS conversion_status, '' AS storage_format`)
	_, err := repo.RecordingStates(t.Context())
	require.Error(t, err)
}

func TestRecordingWatcherRunsUntilCancelled(t *testing.T) {
	a := newAgentHarness(t, "public")
	hub := newEventHub(time.Now, 1)
	w := &recordingWatcher{repo: a.repo, hub: hub, links: a.h.eventLinks}
	require.NoError(t, w.poll(t.Context())) // seeded before it runs
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() {
		w.run(ctx, time.Millisecond)
		close(done)
	}()
	a.store(Operation{MissionName: "New", Filename: "new", Date: "2026-01-01", ConversionStatus: ConversionStatusCompleted})
	require.Eventually(t, func() bool { return len(hub.since(0)) >= 3 }, 5*time.Second, time.Millisecond)
	cancel()
	<-done

	// A failing list is logged and the watcher keeps going.
	broken := &recordingWatcher{repo: newTestRepo(t), hub: hub, links: a.h.eventLinks}
	require.NoError(t, broken.repo.Close())
	ctx, cancel = context.WithCancel(t.Context())
	done = make(chan struct{})
	go func() {
		broken.run(ctx, time.Millisecond)
		close(done)
	}()
	time.Sleep(5 * time.Millisecond)
	cancel()
	<-done
}

func TestWebhookDelivery(t *testing.T) {
	var mu sync.Mutex
	var bodies []string
	var headers []http.Header
	answers := []int{http.StatusServiceUnavailable, http.StatusTooManyRequests, http.StatusOK}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		defer mu.Unlock()
		bodies = append(bodies, string(body))
		headers = append(headers, r.Header.Clone())
		status := answers[0]
		answers = answers[1:]
		w.WriteHeader(status)
	}))
	defer srv.Close()

	sender := newWebhookSender(APIWebhook{URL: srv.URL, Secret: "synthetic-hook-secret", Events: []string{eventRecordingSaved}}, srv.Client())
	var waits []time.Duration
	sender.wait = func(ctx context.Context, d time.Duration) bool {
		waits = append(waits, d)
		return true
	}
	evt := recordingEvent{ID: 7, Type: eventRecordingSaved, At: time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC),
		Recording: recordingEventTarget{ID: 3, Filename: "op"}}
	require.NoError(t, sender.deliver(t.Context(), evt))
	assert.Equal(t, webhookBackoff[:2], waits)
	require.Len(t, bodies, 3)
	var decoded recordingEvent
	require.NoError(t, json.Unmarshal([]byte(bodies[2]), &decoded))
	assert.Equal(t, evt, decoded)
	assert.Equal(t, eventRecordingSaved, headers[2].Get("X-OCAP-Event"))
	assert.Equal(t, "7", headers[2].Get("X-OCAP-Delivery"))
	assert.Equal(t, signWebhook("synthetic-hook-secret", []byte(bodies[2])), headers[2].Get("X-OCAP-Signature"))
	assert.True(t, strings.HasPrefix(headers[2].Get("User-Agent"), "OCAP2-Web/"))
	assert.Equal(t, "application/json", headers[2].Get("Content-Type"))

	// A 4xx other than 429 is final.
	answers = []int{http.StatusNotFound}
	require.ErrorContains(t, sender.deliver(t.Context(), evt), "endpoint answered 404 Not Found")

	// Retries end after the last backoff.
	answers = []int{500, 500, 500, 500}
	waits = nil
	require.ErrorContains(t, sender.deliver(t.Context(), evt), "500")
	assert.Equal(t, webhookBackoff, waits)

	// A stop during the backoff ends the delivery.
	answers = []int{500}
	sender.wait = func(context.Context, time.Duration) bool { return false }
	require.Error(t, sender.deliver(t.Context(), evt))

	// Without a secret there is no signature.
	unsigned := newWebhookSender(APIWebhook{URL: srv.URL}, srv.Client())
	answers = []int{http.StatusNoContent}
	require.NoError(t, unsigned.deliver(t.Context(), evt))
	assert.Empty(t, headers[len(headers)-1].Get("X-OCAP-Signature"))

	// A bad URL or an unreachable endpoint fails.
	bad := newWebhookSender(APIWebhook{URL: "http://[::1"}, srv.Client())
	require.Error(t, bad.deliver(t.Context(), evt))
	gone := newWebhookSender(APIWebhook{URL: "http://127.0.0.1:1"}, srv.Client())
	gone.wait = func(context.Context, time.Duration) bool { return false }
	require.Error(t, gone.deliver(t.Context(), evt))
}

// A webhook endpoint that redirects is not followed: the signed payload goes
// nowhere else, and the redirect is a failed delivery, not a success.
func TestWebhookDoesNotFollowRedirects(t *testing.T) {
	var reached atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reached.Add(1)
	}))
	defer target.Close()
	for _, status := range []int{http.StatusFound, http.StatusTemporaryRedirect} {
		redirect := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/same" {
				w.WriteHeader(http.StatusNoContent)
				return
			}
			to := target.URL
			if r.URL.Query().Has("same") {
				to = "/same"
			}
			http.Redirect(w, r, to, status)
		}))
		for _, url := range []string{redirect.URL, redirect.URL + "?same=1"} {
			sender := newWebhookSender(APIWebhook{URL: url, Secret: "synthetic-hook-secret"}, redirect.Client())
			sender.wait = func(context.Context, time.Duration) bool { return false }
			err := sender.deliver(t.Context(), recordingEvent{ID: 1, Type: eventRecordingSaved})
			require.ErrorContains(t, err, "endpoint answered "+strconv.Itoa(status), url)
		}
		redirect.Close()
	}
	assert.Zero(t, reached.Load(), "the payload never reached the redirect target")
	assert.Nil(t, http.DefaultClient.CheckRedirect, "the shared client is not changed")
}

type webhookTestTransport func(*http.Request) (*http.Response, error)

func (transport webhookTestTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	return transport(req)
}

func TestWebhookLogsOmitDestinationCredentials(t *testing.T) {
	log := captureLogs(t, slog.LevelWarn)
	hook := APIWebhook{
		URL:    "https://synthetic-user:synthetic-url-password@synthetic-host.test/synthetic-path-token?secret=synthetic-query-token",
		Secret: "synthetic-webhook-signature",
	}
	overflow := newWebhookSender(hook, nil)
	overflow.index = 4
	for i := range webhookQueueSize + 1 {
		overflow.enqueue(recordingEvent{ID: int64(i + 1), Type: eventRecordingSaved})
	}

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	transport := webhookTestTransport(func(req *http.Request) (*http.Response, error) {
		cancel()
		return nil, errors.New("connection failed: " + req.URL.String() + " signature=" + hook.Secret)
	})
	sender := newWebhookSender(hook, &http.Client{Transport: transport})
	sender.index = overflow.index
	sender.enqueue(recordingEvent{ID: 42, Type: eventRecordingSaved})
	sender.run(ctx)

	out := log.String()
	assert.Contains(t, out, "webhook queue full, dropping event")
	assert.Contains(t, out, "webhook delivery failed")
	assert.Contains(t, out, "request failed in transport")
	assert.Equal(t, 2, strings.Count(out, `"webhookIndex":4`))
	for _, secret := range []string{"synthetic-user", "synthetic-url-password", "synthetic-host", "synthetic-path-token", "synthetic-query-token", hook.Secret} {
		assert.NotContains(t, out, secret)
	}
}

func TestWebhookQueue(t *testing.T) {
	sender := newWebhookSender(APIWebhook{URL: "http://hooks.example.test", Events: []string{eventRecordingDeleted}}, http.DefaultClient)
	sender.enqueue(recordingEvent{ID: 1, Type: eventRecordingSaved})
	assert.Empty(t, sender.queue, "an unwanted event is not queued")
	for i := range webhookQueueSize + 3 {
		sender.enqueue(recordingEvent{ID: int64(i + 1), Type: eventRecordingDeleted})
	}
	assert.Len(t, sender.queue, webhookQueueSize)
	assert.Equal(t, int64(4), (<-sender.queue).ID, "the oldest were dropped")
	assert.True(t, newWebhookSender(APIWebhook{}, nil).wants("anything"))

	var delivered atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if delivered.Add(1) == 1 {
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer srv.Close()
	runner := newWebhookSender(APIWebhook{URL: srv.URL}, srv.Client())
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() {
		runner.run(ctx)
		close(done)
	}()
	runner.enqueue(recordingEvent{ID: 1, Type: eventRecordingSaved})
	runner.enqueue(recordingEvent{ID: 2, Type: eventRecordingSaved})
	require.Eventually(t, func() bool { return delivered.Load() == 2 }, 5*time.Second, time.Millisecond)
	cancel()
	<-done

	assert.True(t, sleepContext(t.Context(), time.Millisecond))
	stopped, stop := context.WithCancel(t.Context())
	stop()
	assert.False(t, sleepContext(stopped, time.Hour))
}

func TestStartEvents(t *testing.T) {
	var received atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { received.Add(1) }))
	defer srv.Close()

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	a := newAgentHarness(t, "public")
	assert.NotNil(t, a.h.events, "the hub exists without a background context")

	h := &Handler{repoOperation: a.repo, backgroundCtx: ctx, setting: Setting{API: APIConfig{
		EventInterval: 5 * time.Millisecond, Webhooks: []APIWebhook{{URL: srv.URL}},
	}}}
	h.startEvents()
	require.Len(t, h.events.webhooks, 1)
	// The watcher's first look is taken before startEvents returns, so the
	// first recording saved after it is new to it.
	added := a.store(Operation{MissionName: "New", Filename: "new", Date: "2026-01-01", ConversionStatus: ConversionStatusCompleted})
	require.Eventually(t, func() bool { return received.Load() > 0 }, 5*time.Second, time.Millisecond, "events reach the webhook")
	events := h.events.since(0)
	require.NotEmpty(t, events)
	assert.Equal(t, eventRecordingAdded, events[0].Type)
	assert.Equal(t, added.ID, events[0].Recording.ID)
	assert.False(t, h.events.replay(events[0].ID-1).Gap)

	// A first look that fails reports a gap once a later one works: what
	// changed meanwhile cannot be told.
	b := newAgentHarness(t, "public")
	breakQueries(t, b.repo, `CREATE TEMP VIEW operations AS SELECT 1 AS x`)
	late := &Handler{repoOperation: b.repo, backgroundCtx: ctx, setting: Setting{API: APIConfig{EventInterval: 5 * time.Millisecond}}}
	late.startEvents()
	cursor := late.events.lastID()
	assert.False(t, late.events.replay(cursor).Gap)
	_, wake := late.events.subscribe()
	breakQueries(t, b.repo, `DROP VIEW temp.operations`)
	select {
	case <-wake:
	case <-time.After(5 * time.Second):
		t.Fatal("an open stream is not woken for the gap")
	}
	assert.True(t, late.events.replay(cursor).Gap)

	idle := &Handler{setting: Setting{}}
	idle.startEvents()
	assert.NotNil(t, idle.events)
	assert.Zero(t, idle.events.lastID(), "without a database ids start at 0")

	// Each run numbers its events after the last run's; without the
	// counter, ids start at 0.
	c := newAgentHarness(t, "public")
	first := &Handler{repoOperation: c.repo}
	first.startEvents()
	second := &Handler{repoOperation: c.repo}
	second.startEvents()
	assert.Equal(t, first.events.lastID()+eventIDsPerRun, second.events.lastID())
	breakQueries(t, c.repo, `DROP TABLE server_counters`)
	uncounted := &Handler{repoOperation: c.repo}
	uncounted.startEvents()
	assert.Zero(t, uncounted.events.lastID())
}

func TestEventLinks(t *testing.T) {
	h := &Handler{setting: Setting{PrefixURL: "/ocap/"}}
	assert.Equal(t, map[string]string{
		"playback":   "/ocap/recording/4/op",
		"statistics": "/ocap/statistics?mission=4",
		"api":        "/ocap" + agentBasePath + "/tools/get_recording?id=4",
	}, h.eventLinks(4, "op"))
	h.setting.API.PublicURL = "https://ocap.example.test/"
	assert.Equal(t, "https://ocap.example.test/recording/4/a%3Fb%23c%25%20d%2Fe", h.eventLinks(4, "a?b#c% d/e")["playback"])
	assert.Equal(t, "https://ocap.example.test/recording/4/op", h.eventLinks(4, "op")["playback"])
}

func TestRecentEventsTool(t *testing.T) {
	a := newAgentHarness(t, "public")
	status, env := a.call("recent_events", "", nil)
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, "0 recording events.", env.Summary)
	empty := data[map[string]any](t, env)
	start := a.h.events.lastID()
	assert.Equal(t, float64(start), empty["lastId"])
	assert.Equal(t, false, empty["gap"])
	assert.Equal(t, "http://example.com/ocap"+agentBasePath+"/events", empty["stream"])

	a.h.events.publish(eventRecordingAdded, recordingEventTarget{ID: 1})
	a.h.events.publish(eventRecordingSaved, recordingEventTarget{ID: 1})
	a.h.events.publish(eventRecordingAdded, recordingEventTarget{ID: 2})

	status, env = a.call("recent_events", "", map[string]any{"types": []string{eventRecordingAdded}, "limit": 1})
	require.Equal(t, http.StatusOK, status)
	page := data[struct {
		Events []recordingEvent `json:"events"`
		LastID int64            `json:"lastId"`
	}](t, env)
	require.Len(t, page.Events, 1)
	assert.Equal(t, start+1, page.LastID, "the limit cut the list short")
	assert.Equal(t, map[string]any{"sinceId": float64(start + 1)}, env.Next[0].Arguments)

	status, env = a.call("recent_events", "", map[string]any{"sinceId": start + 1, "types": []string{eventRecordingDeleted}})
	require.Equal(t, http.StatusOK, status)
	page = data[struct {
		Events []recordingEvent `json:"events"`
		LastID int64            `json:"lastId"`
	}](t, env)
	assert.Empty(t, page.Events)
	assert.Equal(t, start+3, page.LastID, "with nothing new the newest id is returned")

	status, env = a.call("recent_events", "", map[string]any{"sinceId": 7})
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, true, data[map[string]any](t, env)["gap"], "a cursor from before this run")
	assert.Contains(t, env.Summary, "may be missing")
}

// sseEvent is one event read from the stream.
type sseEvent struct {
	id, event, data string
}

func readSSE(t *testing.T, r *bufio.Reader) sseEvent {
	t.Helper()
	var evt sseEvent
	for {
		line, err := r.ReadString('\n')
		require.NoError(t, err)
		line = strings.TrimRight(line, "\n")
		switch {
		case line == "":
			if evt.event != "" || evt.data != "" {
				return evt
			}
		case strings.HasPrefix(line, "id: "):
			evt.id = strings.TrimPrefix(line, "id: ")
		case strings.HasPrefix(line, "event: "):
			evt.event = strings.TrimPrefix(line, "event: ")
		case strings.HasPrefix(line, "data: "):
			evt.data = strings.TrimPrefix(line, "data: ")
		case strings.HasPrefix(line, ": "):
			return sseEvent{event: "comment", data: strings.TrimPrefix(line, ": ")}
		}
	}
}

func TestRecordingEventStream(t *testing.T) {
	keepAlive := eventKeepAlive
	eventKeepAlive = 20 * time.Millisecond
	defer func() { eventKeepAlive = keepAlive }()

	a := newAgentHarness(t, "password")
	srv := httptest.NewServer(a.srv.Mux)
	defer srv.Close()
	start := a.h.events.lastID()
	id := func(n int64) string { return strconv.FormatInt(start+n, 10) }
	a.h.events.publish(eventRecordingAdded, recordingEventTarget{ID: 1})
	a.h.events.publish(eventRecordingSaved, recordingEventTarget{ID: 1})

	open := func(key, query, lastID string) *http.Response {
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, srv.URL+"/ocap"+agentBasePath+"/events"+query, nil)
		require.NoError(t, err)
		if key != "" {
			req.Header.Set(apiKeyHeader, key)
		}
		if lastID != "" {
			req.Header.Set("Last-Event-ID", lastID)
		}
		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		return resp
	}

	resp := open("", "", "")
	assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
	resp.Body.Close()

	resp = open(testViewerKey, "", id(1))
	require.Equal(t, http.StatusOK, resp.StatusCode)
	assert.Equal(t, "text/event-stream", resp.Header.Get("Content-Type"))
	r := bufio.NewReader(resp.Body)
	replayed := readSSE(t, r)
	assert.Equal(t, sseEvent{id: id(2), event: eventRecordingSaved, data: replayed.data}, replayed, "the missed event is replayed")
	a.h.events.publish(eventRecordingDeleted, recordingEventTarget{ID: 1})
	live := readSSE(t, r)
	assert.Equal(t, id(3), live.id)
	assert.Equal(t, eventRecordingDeleted, live.event)
	assert.Equal(t, sseEvent{event: "comment", data: "keep-alive"}, readSSE(t, r))
	resp.Body.Close()

	resp = open(testViewerKey, "?since=0", "")
	r = bufio.NewReader(resp.Body)
	assert.Equal(t, id(1), readSSE(t, r).id)
	resp.Body.Close()

	// Without a resume point the stream starts with what happens next.
	resp = open(testAdminKey, "", "")
	r = bufio.NewReader(resp.Body)
	a.h.events.publish(eventRecordingAdded, recordingEventTarget{ID: 9})
	next := readSSE(t, r)
	for next.event == "comment" {
		next = readSSE(t, r)
	}
	assert.Equal(t, id(4), next.id)
	resp.Body.Close()

	// A cursor from before the server started is told there is a gap.
	resp = open(testViewerKey, "", "7")
	r = bufio.NewReader(resp.Body)
	assert.Equal(t, sseEvent{id: id(0), event: eventGap, data: "{}"}, readSSE(t, r))
	assert.Equal(t, id(1), readSSE(t, r).id)
	resp.Body.Close()
}

// An open stream ends once its key stops authorizing it, whether an event or
// the keep-alive finds that out, and sends nothing more.
func TestRecordingEventStreamEndsWithItsKey(t *testing.T) {
	keepAlive := eventKeepAlive
	defer func() { eventKeepAlive = keepAlive }()

	for name, test := range map[string]struct {
		keepAlive time.Duration
		publish   bool
		end       func(a *agentHarness, key createdKey, clock *atomic.Int64)
	}{
		"revoked, found by an event": {time.Hour, true, func(a *agentHarness, key createdKey, _ *atomic.Int64) {
			status, env := a.call("revoke_api_key", testAdminKey, map[string]any{"id": key.Key.ID})
			require.Equal(a.t, http.StatusOK, status, env.Error)
		}},
		"revoked, found while idle": {10 * time.Millisecond, false, func(a *agentHarness, key createdKey, _ *atomic.Int64) {
			status, env := a.call("revoke_api_key", testAdminKey, map[string]any{"id": key.Key.ID})
			require.Equal(a.t, http.StatusOK, status, env.Error)
		}},
		"expired, found by an event": {time.Hour, true, func(_ *agentHarness, _ createdKey, clock *atomic.Int64) {
			clock.Store(int64(48 * time.Hour))
		}},
		"expired, found while idle": {10 * time.Millisecond, false, func(_ *agentHarness, _ createdKey, clock *atomic.Int64) {
			clock.Store(int64(48 * time.Hour))
		}},
	} {
		t.Run(name, func(t *testing.T) {
			eventKeepAlive = test.keepAlive
			a := newAgentHarness(t, "password")
			var clock atomic.Int64
			a.h.apiKeys.now = func() time.Time { return time.Now().Add(time.Duration(clock.Load())) }
			status, env := a.call("create_api_key", testAdminKey, map[string]any{"name": "watcher", "role": "viewer", "expiresInDays": 1})
			require.Equal(t, http.StatusOK, status, env.Error)
			key := data[createdKey](t, env)
			srv := httptest.NewServer(a.srv.Mux)
			defer srv.Close()
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/ocap"+agentBasePath+"/events", nil)
			require.NoError(t, err)
			req.Header.Set(apiKeyHeader, key.Secret)
			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			defer resp.Body.Close()
			require.Equal(t, http.StatusOK, resp.StatusCode)
			r := bufio.NewReader(resp.Body)
			first := a.h.events.publish(eventRecordingAdded, recordingEventTarget{ID: 1})
			got := readSSE(t, r)
			for got.event == "comment" {
				got = readSSE(t, r)
			}
			require.Equal(t, strconv.FormatInt(first.ID, 10), got.id)

			test.end(a, key, &clock)
			if test.publish {
				a.h.events.publish(eventRecordingSaved, recordingEventTarget{ID: 2, MissionName: "Private"})
			}
			rest, err := io.ReadAll(r)
			require.NoError(t, err, "the server ends the stream")
			assert.NotContains(t, string(rest), "Private")
		})
	}
}

func TestRecordingEventStreamSkipsEventsAlreadySent(t *testing.T) {
	a := newAgentHarness(t, "public")
	ctx, cancel := context.WithCancel(t.Context())
	req := httptest.NewRequestWithContext(ctx, http.MethodGet, "/ocap"+agentBasePath+"/events?since=0", nil)
	rec := httptest.NewRecorder()
	sent := a.h.events.publish(eventRecordingAdded, recordingEventTarget{ID: 1})
	done := make(chan struct{})
	go func() {
		a.h.serveRecordingEvents(rec, req)
		close(done)
	}()
	// A wake with nothing new does not send the replayed event again.
	require.Eventually(t, func() bool {
		a.h.events.mu.Lock()
		defer a.h.events.mu.Unlock()
		return len(a.h.events.subscribers) == 1
	}, time.Second, time.Millisecond)
	a.h.events.mu.Lock()
	for _, ch := range a.h.events.subscribers {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
	a.h.events.mu.Unlock()
	time.Sleep(10 * time.Millisecond)
	cancel()
	<-done
	assert.Equal(t, 1, strings.Count(rec.Body.String(), "id: "+strconv.FormatInt(sent.ID, 10)+"\n"))
}

func TestToolFormats(t *testing.T) {
	a := newAgentHarness(t, "password")
	list := func(query, key string) (int, []byte) {
		rec := a.serve(http.MethodGet, "/ocap"+agentBasePath+"/tools"+query, key, "")
		return rec.Code, rec.Body.Bytes()
	}

	status, body := list("?format=mcp", testAdminKey)
	require.Equal(t, http.StatusOK, status)
	var mcp struct {
		Tools []struct {
			Name        string         `json:"name"`
			Title       string         `json:"title"`
			Description string         `json:"description"`
			InputSchema map[string]any `json:"inputSchema"`
			Annotations map[string]any `json:"annotations"`
		} `json:"tools"`
	}
	require.NoError(t, json.Unmarshal(body, &mcp))
	assert.Len(t, mcp.Tools, len(a.h.agentToolSet.tools))
	byName := map[string]int{}
	for i, tool := range mcp.Tools {
		byName[tool.Name] = i
	}
	del := mcp.Tools[byName["delete_recordings"]]
	assert.Equal(t, map[string]any{"title": "Delete recordings", "readOnlyHint": false, "openWorldHint": false,
		"destructiveHint": true, "idempotentHint": false}, del.Annotations)
	assert.True(t, strings.HasSuffix(del.Description, " Requires the admin role."))
	assert.Equal(t, "object", del.InputSchema["type"])
	search := mcp.Tools[byName["search_recordings"]]
	assert.Equal(t, map[string]any{"title": search.Title, "readOnlyHint": true, "openWorldHint": false}, search.Annotations)

	// Only the tools the caller may call are listed.
	status, body = list("?format=anthropic", testViewerKey)
	require.Equal(t, http.StatusOK, status)
	var anthropic []map[string]any
	require.NoError(t, json.Unmarshal(body, &anthropic))
	assert.NotEmpty(t, anthropic)
	for _, tool := range anthropic {
		assert.Equal(t, roleViewer, a.h.agentToolSet.byName[tool["name"].(string)].Access)
		assert.Contains(t, tool, "input_schema")
	}
	status, body = list("?format=anthropic", "")
	require.Equal(t, http.StatusOK, status)
	assert.JSONEq(t, "[]", string(body), "no credential, no tools")

	status, body = list("?format=OpenAI", testAdminKey)
	require.Equal(t, http.StatusOK, status)
	var openai []struct {
		Type     string         `json:"type"`
		Function map[string]any `json:"function"`
	}
	require.NoError(t, json.Unmarshal(body, &openai))
	assert.Equal(t, "function", openai[0].Type)
	assert.Equal(t, "server_overview", openai[0].Function["name"])
	assert.Contains(t, openai[0].Function, "parameters")

	status, body = list("?format=openai-responses", testAdminKey)
	require.Equal(t, http.StatusOK, status)
	var responses []map[string]any
	require.NoError(t, json.Unmarshal(body, &responses))
	assert.Equal(t, "function", responses[0]["type"])
	assert.Equal(t, "server_overview", responses[0]["name"])

	status, body = list("?format=yaml", testAdminKey)
	assert.Equal(t, http.StatusBadRequest, status)
	assert.Contains(t, string(body), "format is one of: mcp, anthropic, openai, openai-responses")

	status, body = list("", "")
	require.Equal(t, http.StatusOK, status)
	assert.Contains(t, string(body), `"inputSchema"`, "without format the full catalog is listed")

	_, ok := a.h.formattedTools(principal{role: roleAdmin}, "none")
	assert.False(t, ok)
}

// onHeader calls then once, as the response's status is written.
type onHeader struct {
	*httptest.ResponseRecorder
	then func()
}

func (w onHeader) WriteHeader(status int) {
	w.then()
	w.ResponseRecorder.WriteHeader(status)
}

// A key that stops authorizing while its stream is being set up gets nothing.
func TestRecordingEventStreamRefusesAKeyThatEndsAsItStarts(t *testing.T) {
	a := newAgentHarness(t, "password")
	status, env := a.call("create_api_key", testAdminKey, map[string]any{"name": "watcher", "role": "viewer"})
	require.Equal(t, http.StatusOK, status, env.Error)
	key := data[createdKey](t, env)
	a.h.events.publish(eventRecordingAdded, recordingEventTarget{ID: 1, MissionName: "Private"})

	req := httptest.NewRequest(http.MethodGet, "/ocap"+agentBasePath+"/events?since=0", nil)
	req.Header.Set(apiKeyHeader, key.Secret)
	rec := httptest.NewRecorder()
	a.srv.Mux.ServeHTTP(onHeader{rec, func() {
		status, env := a.call("revoke_api_key", testAdminKey, map[string]any{"id": key.Key.ID})
		require.Equal(t, http.StatusOK, status, env.Error)
	}}, req)
	assert.Equal(t, http.StatusOK, rec.Code)
	assert.NotContains(t, rec.Body.String(), "Private")
}

// Streams are admitted within a budget per caller and in all, anonymous
// viewers of a public server included; a closed stream frees its place.
func TestRecordingEventStreamAdmission(t *testing.T) {
	perCaller, total := maxEventStreamsPerCaller, maxEventStreams
	maxEventStreamsPerCaller, maxEventStreams = 1, 2
	defer func() { maxEventStreamsPerCaller, maxEventStreams = perCaller, total }()

	a := newAgentHarness(t, "public")
	srv := httptest.NewServer(a.srv.Mux)
	defer srv.Close()
	open := func(key string) *http.Response {
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, srv.URL+"/ocap"+agentBasePath+"/events", nil)
		require.NoError(t, err)
		if key != "" {
			req.Header.Set(apiKeyHeader, key)
		}
		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		return resp
	}
	refused := func(resp *http.Response) {
		t.Helper()
		defer resp.Body.Close()
		require.Equal(t, http.StatusTooManyRequests, resp.StatusCode)
		assert.Equal(t, "30", resp.Header.Get("Retry-After"))
		var env envelope
		require.NoError(t, json.NewDecoder(resp.Body).Decode(&env))
		assert.Equal(t, "too_many_streams", env.Error.Code)
	}

	anonymous := open("")
	require.Equal(t, http.StatusOK, anonymous.StatusCode)
	refused(open(""))
	viewer := open(testViewerKey)
	require.Equal(t, http.StatusOK, viewer.StatusCode, "another caller has a budget of its own")
	refused(open(testAdminKey))

	anonymous.Body.Close()
	require.Eventually(t, func() bool {
		a.h.events.mu.Lock()
		defer a.h.events.mu.Unlock()
		return a.h.events.openStreams == 1 && a.h.events.streams["ip:127.0.0.1"] == 0
	}, 5*time.Second, time.Millisecond, "a closed stream frees its place")
	again := open("")
	assert.Equal(t, http.StatusOK, again.StatusCode)
	again.Body.Close()
	viewer.Body.Close()
}

// failingStream is a client connection that stopped taking writes or
// flushes; it records the write deadlines it was given.
type failingStream struct {
	*httptest.ResponseRecorder
	failWrite, failFlush bool
	deadlines            []time.Time
}

func (f *failingStream) Write(p []byte) (int, error) {
	if f.failWrite {
		return 0, errors.New("synthetic write failure")
	}
	return f.ResponseRecorder.Write(p)
}

func (f *failingStream) FlushError() error {
	if f.failFlush {
		return errors.New("synthetic flush failure")
	}
	f.ResponseRecorder.Flush()
	return nil
}

func (f *failingStream) SetWriteDeadline(t time.Time) error {
	f.deadlines = append(f.deadlines, t)
	return nil
}

// A stream whose writes or flushes fail ends at once rather than holding its
// subscription, and every write is given a deadline.
func TestRecordingEventStreamEndsWhenWritesFail(t *testing.T) {
	keepAlive := eventKeepAlive
	defer func() { eventKeepAlive = keepAlive }()
	for name, stream := range map[string]*failingStream{
		"write":            {failWrite: true},
		"flush":            {failFlush: true},
		"keep-alive flush": {},
	} {
		t.Run(name, func(t *testing.T) {
			eventKeepAlive = time.Millisecond
			a := newAgentHarness(t, "public")
			stream.ResponseRecorder = httptest.NewRecorder()
			// The first send works there; the keep-alive's flush fails.
			req := httptest.NewRequest(http.MethodGet, "/ocap"+agentBasePath+"/events?since=0", nil)
			done := make(chan struct{})
			go func() {
				if name == "keep-alive flush" {
					a.h.serveRecordingEvents(&flushOnce{failingStream: stream}, req)
				} else {
					a.h.serveRecordingEvents(stream, req)
				}
				close(done)
			}()
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				t.Fatal("the stream did not end")
			}
			assert.Empty(t, a.h.events.subscribers, "the subscription is released")
			assert.Zero(t, a.h.events.openStreams, "the admission is released")
			if name == "write" {
				require.NotEmpty(t, stream.deadlines)
				assert.WithinDuration(t, time.Now().Add(eventWriteTimeout), stream.deadlines[0], 5*time.Second)
			}
		})
	}
}

// After a failed write the stream writes nothing more and does not flush.
func TestSSEWriterStopsAfterAFailure(t *testing.T) {
	stream := &failingStream{ResponseRecorder: httptest.NewRecorder(), failWrite: true}
	w := &sseWriter{w: stream, rc: http.NewResponseController(stream)}
	w.printf("data: %d\n\n", 1)
	stream.failWrite = false
	w.printf("data: %d\n\n", 2)
	assert.False(t, w.flush())
	assert.Len(t, stream.deadlines, 1, "the second write is not attempted")
	assert.Empty(t, stream.Body.String())
	assert.False(t, stream.Flushed)
}

// flushOnce lets the first flush through and fails the rest.
type flushOnce struct {
	*failingStream
	flushed bool
}

func (f *flushOnce) FlushError() error {
	if f.flushed {
		return errors.New("synthetic flush failure")
	}
	f.flushed = true
	return f.failingStream.FlushError()
}

type revokeOnEvent struct {
	*httptest.ResponseRecorder
	revoke func()
}

func (w *revokeOnEvent) Write(b []byte) (int, error) {
	n, err := w.ResponseRecorder.Write(b)
	if w.revoke != nil && strings.Contains(string(b), "First private") {
		w.revoke()
		w.revoke = nil
	}
	return n, err
}

func TestRecordingEventStreamRevokedDuringReplay(t *testing.T) {
	for _, mode := range []string{"password", "public"} {
		a := newAgentHarness(t, mode)
		status, env := a.call("create_api_key", testAdminKey, map[string]any{"name": "watcher", "role": "viewer"})
		require.Equal(t, 200, status)
		key := data[createdKey](t, env)
		for i, name := range []string{"First private", "Second private"} {
			a.h.events.publish(eventRecordingAdded, recordingEventTarget{ID: int64(i + 1), MissionName: name})
		}
		ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
		req := httptest.NewRequestWithContext(ctx, http.MethodGet, "/ocap"+agentBasePath+"/events?since=0", nil)
		req.Header.Set(apiKeyHeader, key.Secret)
		rec := &revokeOnEvent{httptest.NewRecorder(), func() {
			status, _ := a.call("revoke_api_key", testAdminKey, map[string]any{"id": key.Key.ID})
			require.Equal(t, 200, status)
		}}
		a.srv.Mux.ServeHTTP(rec, req)
		assert.NoError(t, ctx.Err())
		cancel()
		assert.Contains(t, rec.Body.String(), "First private")
		assert.NotContains(t, rec.Body.String(), "Second private")
	}
}
