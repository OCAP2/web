package storage

import (
	"encoding/json"
	"strings"
)

// ResolveMissionName chooses the mission's display name from Arma 3 metadata.
// Arma 3 sets missionName to the PBO/folder name, while mission makers set
// briefingName (Eden title or description.ext) and/or onLoadName
// (description.ext). When briefingName is not set, Arma 3 defaults it to
// missionName, so a distinct briefingName takes priority, followed by
// onLoadName, falling back to briefingName and finally missionName.
func ResolveMissionName(missionName, briefingName, onLoadName string) string {
	missionName = strings.TrimSpace(missionName)
	briefingName = strings.TrimSpace(briefingName)
	onLoadName = strings.TrimSpace(onLoadName)

	if briefingName != "" && briefingName != missionName {
		return briefingName
	}
	if onLoadName != "" {
		return onLoadName
	}
	if briefingName != "" {
		return briefingName
	}
	return missionName
}

func v2MetadataOnLoadName(metadataJSON []byte) string {
	if len(metadataJSON) == 0 {
		return ""
	}
	var meta struct {
		Mission *struct {
			OnLoadName string `json:"onLoadName"`
		} `json:"mission"`
	}
	if err := json.Unmarshal(metadataJSON, &meta); err != nil || meta.Mission == nil {
		return ""
	}
	return meta.Mission.OnLoadName
}
