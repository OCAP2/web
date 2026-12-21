package server

import (
	"encoding/json"
	"strings"

	"github.com/OCAP2/web/internal/storage"
)

// RecordingPlayerIdentities links units, connections and Zeus slots within
// one recording. Legacy entries without a UID inherit it only from a name
// that one UID used in this recording.
type RecordingPlayerIdentities struct {
	uids map[string]string
	Zeus []RecordingZeusSlot
}

// RecordingZeusSlot is a player's Zeus identity from a zeusEntity event.
type RecordingZeusSlot struct {
	Name string `json:"name"`
	UID  string `json:"playerUid"`
}

// ResolveRecordingPlayerIdentities learns identities from the recording's
// player units, connection events and Zeus slots.
func ResolveRecordingPlayerIdentities(m *storage.Manifest) RecordingPlayerIdentities {
	players := RecordingPlayerIdentities{uids: make(map[string]string)}
	learn := func(name, uid string) {
		key, uid := NameKey(name), strings.TrimSpace(uid)
		if key == "" || uid == "" {
			return
		}
		if known, ok := players.uids[key]; ok && known != uid {
			players.uids[key] = "" // a shared name carries no UID
			return
		}
		players.uids[key] = uid
	}
	for _, ent := range m.Entities {
		if ent.Type == "unit" && ent.IsPlayer {
			learn(ent.Name, ent.PlayerUID)
		}
	}
	for _, evt := range m.Events {
		switch evt.Type {
		case "connected", "disconnected":
			learn(evt.Message, evt.PlayerUID)
		case "zeusEntity":
			var slot RecordingZeusSlot
			if json.Unmarshal([]byte(evt.Message), &slot) == nil && NameKey(slot.Name) != "" {
				learn(slot.Name, slot.UID)
				players.Zeus = append(players.Zeus, slot)
			}
		}
	}
	return players
}

// UID returns an explicit UID when present or the UID known by a unique name.
func (p RecordingPlayerIdentities) UID(name, uid string) string {
	if uid = strings.TrimSpace(uid); uid != "" {
		return uid
	}
	return p.uids[NameKey(name)]
}

// Key is the Statistics identity for an entry in the recording.
func (p RecordingPlayerIdentities) Key(name, uid string) string {
	return PlayerKey(p.UID(name, uid), name)
}
