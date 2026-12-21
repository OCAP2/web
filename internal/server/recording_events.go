package server

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Recording events tell scripts and bots what changed in the archive without
// polling it. A watcher compares the recording list with what it saw last,
// so changes made by any path are reported: uploads, streams, conversions,
// the admin page and the CLI in another process alike.
const (
	eventRecordingAdded     = "recording.added"
	eventRecordingSaved     = "recording.saved"
	eventRecordingCompleted = "recording.completed"
	eventRecordingFailed    = "recording.failed"
	eventRecordingDeleted   = "recording.deleted"
)

// recordingEventTypes are the event types, in the order they can occur.
var recordingEventTypes = []string{
	eventRecordingAdded, eventRecordingSaved, eventRecordingCompleted, eventRecordingFailed, eventRecordingDeleted,
}

const (
	// eventReplaySize is how many recent events a reconnecting client or
	// recent_events can catch up on.
	eventReplaySize = 200
	// eventIDsPerRun is the room each run of the server leaves for event
	// ids. A run numbers its events after epoch*eventIDsPerRun, its epoch
	// counted in the database, so ids stay below the 2^53 a JSON number
	// holds exactly for 2^23 runs.
	eventIDsPerRun = 1 << 30
	// eventEpochCounter names the counter of the server's runs.
	eventEpochCounter = "event_epoch"
	// maxEventCursor is the largest id a client can pass back.
	maxEventCursor = 1<<53 - 1
	// webhookQueueSize bounds the deliveries waiting per webhook; the oldest
	// is dropped when a slow endpoint lets it fill.
	webhookQueueSize = 100
	webhookTimeout   = 10 * time.Second
)

// webhookBackoff spaces the attempts of one delivery; tests shorten it.
var webhookBackoff = []time.Duration{time.Second, 5 * time.Second, 25 * time.Second}

// recordingEvent is one change of a recording.
type recordingEvent struct {
	ID        int64                `json:"id"`
	Type      string               `json:"type"`
	At        time.Time            `json:"at"`
	Recording recordingEventTarget `json:"recording"`
}

// recordingEventTarget is the recording an event is about, as it was then.
type recordingEventTarget struct {
	ID          int64             `json:"id"`
	Filename    string            `json:"filename"`
	MissionName string            `json:"missionName"`
	WorldName   string            `json:"worldName"`
	Tag         string            `json:"tag"`
	Date        string            `json:"date"`
	Status      string            `json:"status"`
	Links       map[string]string `json:"links"`
}

// eventHub numbers events, keeps the recent ones, wakes the stream
// subscribers and feeds the webhooks. Events live in memory only, so ids are
// numbered from the run's epoch, counted in the database: they keep
// increasing across restarts, whatever the clock does, and an id from an
// earlier run is below this run's and recognized as one it cannot replay
// from.
type eventHub struct {
	now func() time.Time

	mu  sync.Mutex
	seq int64
	// dropped is the newest id that cannot be replayed: at first the one
	// before this run's first, later the newest to leave recent.
	dropped     int64
	recent      []recordingEvent
	subscribers map[int]chan struct{}
	nextSub     int
	webhooks    []*webhookSender
	// streams counts the open event streams of each caller, by rate key;
	// openStreams is their total.
	streams     map[string]int
	openStreams int
}

func newEventHub(now func() time.Time, epoch int64) *eventHub {
	start := epoch * eventIDsPerRun
	return &eventHub{now: now, seq: start, dropped: start, subscribers: map[int]chan struct{}{}, streams: map[string]int{}}
}

// admitStream reserves a stream for the caller named by key, within the
// server's and the caller's budget, and returns its release.
func (e *eventHub) admitStream(key string) (func(), bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.openStreams >= maxEventStreams || e.streams[key] >= maxEventStreamsPerCaller {
		return nil, false
	}
	e.openStreams++
	e.streams[key]++
	return func() {
		e.mu.Lock()
		defer e.mu.Unlock()
		e.openStreams--
		if e.streams[key]--; e.streams[key] == 0 {
			delete(e.streams, key)
		}
	}, true
}

// publish records an event and passes it on. A subscriber is only woken and
// reads the replay buffer from its own cursor, so a slow one loses nothing
// the buffer still holds.
func (e *eventHub) publish(eventType string, target recordingEventTarget) recordingEvent {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.seq++
	evt := recordingEvent{ID: e.seq, Type: eventType, At: e.now().UTC(), Recording: target}
	e.recent = append(e.recent, evt)
	if excess := len(e.recent) - eventReplaySize; excess > 0 {
		e.dropped = e.recent[excess-1].ID
		e.recent = e.recent[excess:]
	}
	for _, wake := range e.subscribers {
		select {
		case wake <- struct{}{}:
		default: // already woken
		}
	}
	for _, hook := range e.webhooks {
		hook.enqueue(evt)
	}
	return evt
}

// eventReplay is what the buffer holds for a cursor, read at one moment.
type eventReplay struct {
	// Events are those after From, oldest first.
	Events []recordingEvent
	// From is the cursor replayed from, Last the newest id there is.
	From, Last int64
	// Gap reports that events after the caller's cursor may be missing: it
	// is older than the buffer or from an earlier run of the server.
	Gap bool
}

// replay returns the events after since. A since of 0 asks for whatever is
// kept and is never a gap.
func (e *eventHub) replay(since int64) eventReplay {
	e.mu.Lock()
	defer e.mu.Unlock()
	r := eventReplay{Events: []recordingEvent{}, From: since, Last: e.seq,
		Gap: since != 0 && (since < e.dropped || since > e.seq)}
	if r.Gap {
		r.From = e.dropped
	}
	if i := slices.IndexFunc(e.recent, func(evt recordingEvent) bool { return evt.ID > r.From }); i >= 0 {
		r.Events = slices.Clone(e.recent[i:])
	}
	return r
}

// lastID is the id of the newest event, or the one before the first.
func (e *eventHub) lastID() int64 {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.seq
}

// markGap tells every cursor up to now that events may be missing after it.
func (e *eventHub) markGap() {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.seq++
	e.dropped = e.seq
	for _, wake := range e.subscribers {
		select {
		case wake <- struct{}{}:
		default:
		}
	}
}

func (e *eventHub) subscribe() (int, <-chan struct{}) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.nextSub++
	wake := make(chan struct{}, 1)
	e.subscribers[e.nextSub] = wake
	return e.nextSub, wake
}

func (e *eventHub) unsubscribe(id int) {
	e.mu.Lock()
	defer e.mu.Unlock()
	delete(e.subscribers, id)
}

// watchedRecording is what the watcher compares between two looks.
type watchedRecording struct {
	target recordingEventTarget
	// format is the storage format: a failed row stored as JSON holds a
	// saved recording whose conversion failed; a failed native one, a
	// stream that was never saved.
	format string
}

// saved reports whether the recording's data is stored.
func (r watchedRecording) saved() bool {
	switch r.target.Status {
	case ConversionStatusStreaming:
		return false
	case ConversionStatusFailed:
		return r.format == "json"
	}
	return true
}

// recordingWatcher turns changes of the recording list into events.
type recordingWatcher struct {
	repo  *RepoOperation
	hub   *eventHub
	links func(id int64, filename string) map[string]string

	seen   map[int64]watchedRecording
	seeded bool
	// seedLate is set when the look made before requests were accepted
	// failed: the look that seeds later cannot tell what changed meanwhile,
	// so it reports a gap.
	seedLate bool
}

// poll compares the recording list with the last look and publishes what
// changed. The first look only remembers the list.
func (w *recordingWatcher) poll(ctx context.Context) error {
	states, err := w.repo.RecordingStates(ctx)
	if err != nil {
		return err
	}
	current := make(map[int64]watchedRecording, len(states))
	for _, state := range states {
		state.target.Links = w.links(state.target.ID, state.target.Filename)
		current[state.target.ID] = state
	}
	if w.seeded {
		w.publishChanges(current)
	} else if w.seedLate {
		w.hub.markGap()
	}
	w.seen, w.seeded = current, true
	return nil
}

func (w *recordingWatcher) publishChanges(current map[int64]watchedRecording) {
	ids := make([]int64, 0, len(current)+len(w.seen))
	for id := range current {
		ids = append(ids, id)
	}
	for id := range w.seen {
		if _, ok := current[id]; !ok {
			ids = append(ids, id)
		}
	}
	slices.Sort(ids)
	for _, id := range ids {
		before, existed := w.seen[id]
		now, exists := current[id]
		if !exists {
			w.hub.publish(eventRecordingDeleted, before.target)
			continue
		}
		status := now.target.Status
		if !existed {
			w.hub.publish(eventRecordingAdded, now.target)
		}
		// A recording is saved once: when it is first seen stored, which an
		// upload already is when its row appears, even when its conversion
		// failed before this look.
		if now.saved() && (!existed || !before.saved()) {
			w.hub.publish(eventRecordingSaved, now.target)
		}
		// A recording that could already be played from its JSON copy stays
		// completed while it is converted.
		converted := existed && before.format == "json" && now.format == "protobuf"
		if status == ConversionStatusCompleted && (!existed || before.target.Status != ConversionStatusCompleted || converted) {
			w.hub.publish(eventRecordingCompleted, now.target)
		}
		if status == ConversionStatusFailed && (!existed || before.target.Status != ConversionStatusFailed) {
			w.hub.publish(eventRecordingFailed, now.target)
		}
	}
}

// run polls every interval until ctx ends.
func (w *recordingWatcher) run(ctx context.Context, interval time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		if err := w.poll(ctx); err != nil && ctx.Err() == nil {
			slog.Warn("recording events: list recordings", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// startEvents sets up the event hub and its webhooks, and starts the
// watcher and the webhook senders. Those run only with a background context
// and a database: without a context nothing would stop them.
func (h *Handler) startEvents() {
	// Without the run's epoch, ids start at 0: a cursor from an earlier run
	// is then ahead of them, and still told it missed events.
	var epoch int64
	if h.repoOperation != nil {
		n, err := h.repoOperation.NextCounter(context.Background(), eventEpochCounter)
		if err != nil {
			slog.Error("recording events: count this run", "error", err)
		}
		epoch = n
	}
	h.events = newEventHub(h.clock, epoch)
	for i, hook := range h.setting.API.Webhooks {
		sender := newWebhookSender(hook, nil)
		sender.index = i
		h.events.webhooks = append(h.events.webhooks, sender)
	}
	if h.backgroundCtx == nil || h.repoOperation == nil {
		return
	}
	for _, sender := range h.events.webhooks {
		go sender.run(h.backgroundCtx)
	}
	interval := h.setting.API.EventInterval
	if interval <= 0 {
		interval = defaultEventInterval
	}
	watcher := &recordingWatcher{repo: h.repoOperation, hub: h.events, links: h.eventLinks}
	// The first look is taken now, before the server accepts requests, so a
	// recording saved by the first of them is an event, not part of the
	// recordings already there.
	if err := watcher.poll(h.backgroundCtx); err != nil {
		slog.Warn("recording events: list recordings; a gap is reported once it works", "error", err)
		watcher.seedLate = true
	}
	go watcher.run(h.backgroundCtx, interval)
}

// RecordingStates lists every recording with what its events report.
func (r *RepoOperation) RecordingStates(ctx context.Context) ([]watchedRecording, error) {
	rows, err := r.db.QueryContext(ctx,
		`SELECT id, filename, mission_name, world_name, tag, date, conversion_status, storage_format FROM operations ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var states []watchedRecording
	for rows.Next() {
		var w watchedRecording
		t := &w.target
		if err := rows.Scan(&t.ID, &t.Filename, &t.MissionName, &t.WorldName, &t.Tag, &t.Date, &t.Status, &w.format); err != nil {
			return nil, err
		}
		states = append(states, w)
	}
	return states, rows.Err()
}

// webhookSender delivers events to one endpoint, one at a time and in order.
type webhookSender struct {
	index     int // position in api.webhooks, for logs
	hook      APIWebhook
	client    *http.Client
	userAgent string
	queue     chan recordingEvent
	// wait sleeps between attempts; it returns early when ctx ends.
	wait func(ctx context.Context, d time.Duration) bool
}

// newWebhookSender delivers to hook with a copy of client that follows no
// redirect: a redirect could turn the signed POST into a GET, or carry the
// payload to another origin, and its final answer would pass for a delivery.
// The 3xx itself is reported as a failed delivery.
func newWebhookSender(hook APIWebhook, client *http.Client) *webhookSender {
	own := &http.Client{}
	if client != nil {
		*own = *client
	}
	own.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &webhookSender{
		hook: hook, client: own, userAgent: "OCAP2-Web/" + BuildVersion,
		queue: make(chan recordingEvent, webhookQueueSize), wait: sleepContext,
	}
}

func sleepContext(ctx context.Context, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

// wants reports whether the webhook subscribed to an event type.
func (s *webhookSender) wants(eventType string) bool {
	return len(s.hook.Events) == 0 || slices.Contains(s.hook.Events, eventType)
}

// enqueue queues an event the webhook wants, dropping the oldest queued one
// when the queue is full.
func (s *webhookSender) enqueue(evt recordingEvent) {
	if !s.wants(evt.Type) {
		return
	}
	for {
		select {
		case s.queue <- evt:
			return
		default:
		}
		select {
		case dropped := <-s.queue:
			slog.Warn("webhook queue full, dropping event", "webhookIndex", s.index, "event", dropped.ID)
		default:
		}
	}
}

// run delivers queued events until ctx ends.
func (s *webhookSender) run(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case evt := <-s.queue:
			if err := s.deliver(ctx, evt); err != nil {
				slog.Warn("webhook delivery failed", "webhookIndex", s.index, "event", evt.ID, "type", evt.Type, "error", err)
			}
		}
	}
}

// deliver posts one event, retrying a network failure, a 429 or a 5xx
// answer with backoff. Another 4xx answer is final.
func (s *webhookSender) deliver(ctx context.Context, evt recordingEvent) error {
	body, _ := json.Marshal(evt) // its fields always encode
	var lastErr error
	for attempt := 0; ; attempt++ {
		retry, err := s.post(ctx, evt, body)
		if err == nil {
			return nil
		}
		lastErr = err
		if !retry || attempt >= len(webhookBackoff) || !s.wait(ctx, webhookBackoff[attempt]) {
			return lastErr
		}
	}
}

func (s *webhookSender) post(ctx context.Context, evt recordingEvent, body []byte) (retry bool, err error) {
	ctx, cancel := context.WithTimeout(ctx, webhookTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.hook.URL, bytes.NewReader(body))
	if err != nil {
		return false, errors.New("could not create request")
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", s.userAgent)
	req.Header.Set("X-OCAP-Event", evt.Type)
	req.Header.Set("X-OCAP-Delivery", strconv.FormatInt(evt.ID, 10))
	if s.hook.Secret != "" {
		req.Header.Set("X-OCAP-Signature", signWebhook(s.hook.Secret, body))
	}
	resp, err := s.client.Do(req)
	if err != nil {
		// Transport errors can echo credentials from any part of the destination.
		return true, errors.New("request failed in transport")
	}
	resp.Body.Close()
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return false, nil
	}
	retry = resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500
	return retry, fmt.Errorf("endpoint answered %d %s", resp.StatusCode, http.StatusText(resp.StatusCode))
}

// signWebhook is the X-OCAP-Signature of a body: sha256= and the hex
// HMAC-SHA256 of the body with the webhook's secret.
func signWebhook(secret string, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(body)
	return "sha256=" + hex.EncodeToString(mac.Sum(nil))
}

// eventLinks returns the links of a recording event: absolute under
// api.publicURL, else relative to this server's root.
func (h *Handler) eventLinks(id int64, filename string) map[string]string {
	base := strings.TrimRight(h.setting.API.PublicURL, "/")
	if base == "" {
		base = strings.TrimRight(h.setting.PrefixURL, "/")
	}
	ids := strconv.FormatInt(id, 10)
	segment := url.PathEscape(filename)
	return map[string]string{
		"playback":   base + "/recording/" + ids + "/" + segment,
		"statistics": base + "/statistics?mission=" + ids,
		"api":        base + agentBasePath + "/tools/get_recording?id=" + ids,
	}
}

// eventGap tells a stream client that events may be missing before the ones
// that follow, so it should read the recording list again.
const eventGap = "gap"

// serveRecordingEvents streams recording events as server-sent events. A
// client resuming with Last-Event-ID, or ?since=, first gets the events it
// missed that are still in the replay buffer, after a gap event when some may
// not be. The credential is checked again before anything is sent, so the
// stream ends once it is revoked or expires.
func (h *Handler) serveRecordingEvents(w http.ResponseWriter, r *http.Request) {
	tool := &agentTool{Name: "recent_events", Access: roleViewer}
	p := h.requestPrincipal(r)
	if !roleAllows(p.role, roleViewer) || !p.allowsTool(tool.Name) {
		writeAgentFailure(w, "", h.accessError(p, tool))
		return
	}
	// A revoked key can otherwise fall back to another credential on the
	// same request, including anonymous access on a public server.
	authorized := func() bool {
		current := h.requestPrincipal(r)
		return current.subject == p.subject && current.role == p.role && current.keyID == p.keyID && current.allowsTool(tool.Name)
	}
	// Anonymous viewers of a public server are admitted too, so streams are
	// bounded in all and per caller: each one holds a connection.
	release, admitted := h.events.admitStream(p.rateKey(r))
	if !admitted {
		writeAgentFailure(w, "", &agentError{Status: http.StatusTooManyRequests, Code: "too_many_streams",
			Message: "too many event streams are open", RetryAfterSeconds: 30,
			Hint: "close another stream of this caller, or poll recent_events instead"})
		return
	}
	defer release()
	sub, wake := h.events.subscribe()
	defer h.events.unsubscribe(sub)
	cursor, resumed := h.events.lastID(), false
	if raw := r.Header.Get("Last-Event-ID"); raw != "" {
		cursor, _ = strconv.ParseInt(raw, 10, 64)
		resumed = true
	} else if raw := r.URL.Query().Get("since"); raw != "" {
		cursor, _ = strconv.ParseInt(raw, 10, 64)
		resumed = true
	}
	// The stream outlives the server's write timeout; each write gets a
	// deadline of its own instead, so a client that stops reading ends it.
	out := &sseWriter{w: w, rc: http.NewResponseController(w)}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	if !resumed {
		// An id of its own lets a client that reconnects before the first
		// event resume from here.
		out.printf("id: %d\n\n", cursor)
	}
	send := func() bool {
		if !authorized() {
			return false
		}
		missed := h.events.replay(cursor)
		if missed.Gap {
			cursor = missed.From
			out.printf("id: %d\nevent: %s\ndata: {}\n\n", cursor, eventGap)
		}
		for _, evt := range missed.Events {
			if !authorized() {
				return false
			}
			data, _ := json.Marshal(evt) // its fields always encode
			out.printf("id: %d\nevent: %s\ndata: %s\n\n", evt.ID, evt.Type, data)
			cursor = evt.ID
		}
		return out.flush()
	}
	if !send() {
		return
	}
	keepAlive := time.NewTicker(eventKeepAlive)
	defer keepAlive.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-wake:
			if !send() {
				return
			}
		case <-keepAlive.C:
			if !authorized() {
				return
			}
			out.printf(": keep-alive\n\n")
			if !out.flush() {
				return
			}
		}
	}
}

// defaultEventInterval is the watcher's interval when api.eventInterval is
// unset, as it is for a Handler built without the settings loader.
const defaultEventInterval = 10 * time.Second

// eventKeepAlive spaces the comments that keep an idle stream open through
// proxies; tests shorten it.
var eventKeepAlive = 25 * time.Second

// Event stream budgets: open streams in all and per caller, and how long
// one write to a stream may take. Tests change them.
var (
	maxEventStreams          = 256
	maxEventStreamsPerCaller = 4
	eventWriteTimeout        = 10 * time.Second
)

// sseWriter writes a stream with a deadline for each write and remembers
// the first failure, after which it writes nothing more.
type sseWriter struct {
	w   http.ResponseWriter
	rc  *http.ResponseController
	err error
}

func (s *sseWriter) printf(format string, args ...any) {
	if s.err != nil {
		return
	}
	// A writer without deadlines still ends the stream when a write fails.
	_ = s.rc.SetWriteDeadline(time.Now().Add(eventWriteTimeout))
	_, s.err = fmt.Fprintf(s.w, format, args...)
}

// flush sends what was written and reports whether the stream still works.
func (s *sseWriter) flush() bool {
	if s.err == nil {
		s.err = s.rc.Flush()
	}
	return s.err == nil
}
