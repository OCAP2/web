package testkit

// Bump this when case inputs or expected behavior change.
const fixtureVersion = "ocap-local-v24"

type testStep struct {
	target string
	tests  []string
}

type testCase struct {
	name, description string
	steps             []testStep
}

// Keep the list explicit. Each Go selector is a top-level test and each UI
// selector is one test file with synthetic or stubbed inputs.
var cases = []testCase{
	{"filename-migration", "Legacy filename repair, rerun, and a failed candidate scan", []testStep{
		{"./internal/server", []string{"TestMigrationRerun", "TestMigrationV11DecodeFilenames", "TestMigrationV11_DBCollisionSkipped", "TestMigrationV11_FilesystemCollisionSkipped", "TestMigrateDecodeFilenames_IterationErrorLeavesVersionUnchanged"}},
		{"./internal/server", []string{"TestMigrationV16OperationsIndexes", "TestScanRejectsPartialResultsAfterIterationError"}},
	}},
	{"legacy-upload", "Recording replacement, failure without a row, and legacy playback", []testStep{
		{"./internal/server", []string{"TestIntegration_UploadSameFilenameReplaces", "TestIntegration_FailedReuploadPreservesExisting", "TestIntegration_UploadWriteFailureLeavesNoRow", "TestIntegration_ServeLegacyRawJSONAsGz", "TestUploadIsPublishedAfterACheckRewritingTheRecordingItReplaces", "TestRecordingFilesChangeOnlyUnderTheCheckLock", "TestUploadCleanupPreservesNeighboringRecordings", "TestInterruptedUploadRecovery", "TestUploadRecoveryWaitsForArtifactsToBeRestorable", "TestUploadRollbackReservesNeighborConversionOutput", "TestDeleteRejectsRecordingWithPendingUploadRecovery"}},
	}},
	{"route-access", "Registered recording routes grant viewer reads, deny admin writes, and expose paging to other origins", []testStep{
		{"./internal/server", []string{"TestRecordingRouteAccess", "TestStoreOperation_WrongSecret", "TestHandleStream_WrongSecret", "TestRecordingListPagingHeadersAreExposedCrossOrigin", "TestAuditPagesMoveForwardWhileTheLogGrows", "TestPatchWritesOnlyTheFieldsItNames", "TestPlayerLeaderboardPagesFollowTheLastPlayer"}},
		{"./internal/server", []string{"TestDatabaseFilesUnavailableThroughRegisteredRoutes", "TestMalformedKeyRestrictionsDoNotGrantStoredAuthority", "TestScopedDownloadRequiresSeparateCredentialOnPrivateMux"}},
	}},
	{"steam-boundary", "Verified identity, denied allowlist access, and optional profile failures", []testStep{
		{"./internal/server", []string{"TestSteamCallback_MissingNonce", "TestSteamCallback_VerifyError", "TestSteamCallback_AllowlistMode_DeniedUser", "TestSteamCallback_AllowlistMode_DBErrorRedirectsToSteamError", "TestSteamCallback_AllowlistMode_AdminBypass", "TestSteamCallback_SteamAPIError", "TestSteamCallback_WithSteamAPIKey"}},
	}},
	{"stream-recovery", "Reconnect, repeated starts, partial replay, durable end, and discard retry", []testStep{
		{"./internal/server", []string{
			"TestStreamResume_ReconnectContinuesSameRecording",
			"TestStreamResume_ConcurrentRepeatedStartsShareOneSession",
			"TestAgentFinalizeRejectsConflictingLiveSessions",
			"TestStreamResume_FullReplayReplacesPartialSegment",
			"TestStreamResume_IncompleteReplayKeepsEarlierSegments",
			"TestStreamResume_WebRestartMidMission",
			"TestStreamResume_EndNotAcknowledgedBeforeSaveSucceeds",
			"TestStreamDiscard_FailedRemovalIsRepeated",
			"TestStreamDiscard_LostAckResolvedByResume",
			"TestStreamCleanupPreservesRecordingReplacedWhileWaitingForItsLock",
			"TestStreamRemovalKeepsAnotherRecordingsFiles",
			"TestSaveFinalizedStreamPublishesCountersAtomically",
			"TestStreamRegistryReserveWaitsForConcurrentStart",
			"TestSendStreamPings_StopsOnWriteError",
			"TestSendStreamPings_StopsWhenDoneCloses",
			"TestHandleStream_V2FailurePreservesLegacyFallback",
			"TestHandleStream_V2FailureWithoutFallbackLeavesNoLegacyRecording",
		}},
		{"./internal/conversion", []string{"TestNativeReconnectGapAgreesAcrossPlaybackV1AndStatistics", "TestNativeCombatUsesEventSideAfterHistoricalReconnect"}},
	}},
	{"conversion-recovery", "Recover interrupted conversions and backfill stored formats", []testStep{
		{"./internal/conversion", []string{"TestRecoveryDoesNotRequeueACompletedConversion", "TestRetryAndRecoveryPreserveConvertedV1WithoutAUsableSource"}},
		{"./internal/server", []string{"TestConversionPublicationRecoversSwapAfterReopen", "TestDatabaseSpellingsShareThePublicationLock", "TestStorageFormatIsNotChangedUnderAConversion", "TestAgentConvertPendingResetsOnlyWithinTheLimit"}},
		{"./internal/conversion", []string{"TestWorker_CleanupInterrupted", "TestWorker_CleanupInterrupted_RetryFailed", "TestWorker_CleanupInterrupted_LeavesStreaming", "TestConvertOperation_UpdateStorageFormatError", "TestNativeV2SurvivesLegacyConversionAndStatsBackfill", "TestUploadWithConverterPreservesNeighboringPlainJSON", "TestConvertOperation_RefusedOutputPathKeepsReadableJSON", "TestBackfillPlayerIndexFallsBackToPlainJSONForSteamUIDs", "TestNativeFirstBackfillRejectsTruncatedSparseChunkThenRestores", "TestFirstBackfillRetriesArtifactsAfterRestart", "TestFirstBackfillRepairsRestoredManifestAfterRestart", "TestFirstBackfillRepairsCombinedNativeArtifactRestore", "TestFirstBackfillRepairsSameSizeCompressedArtifactAfterRestart", "TestFirstBackfillRetriesConvertedV1WhenSourceReturns", "TestFirstBackfillRetriesPlainJSONWhenGzipReturns", "TestBackfillRepairsNativeCompletionWithLivePlayerCount", "TestBackfillIndexesHistoricalV1ProtobufOnlyRecording", "TestNativeBackfillDistinguishesUnidentifiedKillerFromSoldierZero"}},
		{"./internal/server", []string{"TestRetryConversion", "TestRetryConversion_NotFailed", "TestHandlerAdmin_RetryV2AndDeleteLocked", "TestRetryConversionRespectsUploadRollbackForNativeOnlyRecording", "TestStalePlayerIndexJobWritesNothing", "TestDeleteRemovesTheRecordingAndItsIndexTogether"}},
	}},
	{"playback-delivery", "Negotiated recording artifacts and UI compatibility with stored formats", []testStep{
		{"./internal/conversion", []string{"TestAgentCachesFollowSameMetadataChunkRepair", "TestAgentCachesFollowSameMetadataManifestRepair", "TestAgentPositionsRejectTruncatedV1ChunkAndAcceptHistoricalBounds", "TestAgentTimelineUsesStatisticsPlayerIdentities", "TestAgentPositionsFollowJSONPlayback", "TestAgentDownloadURLStaysWithItsRecording"}},
		{"./internal/server", []string{"TestIntegration_ConversionAndStaticServing", "TestIntegration_PrecompressedArtifactServing", "TestStoredPasswordsNeverLeaveTheServer", "TestStaleSidecarAfterAFailedMaskIsNotServed", "TestReplacingUploadIsMaskedBeforeItIsPublished", "TestStagedUploadIsNeverServed", "TestStoredRecordingIsNotServedByAnotherName", "TestADamagedPartKeepsOnlyItselfFromBeingServed", "TestSidecarWithoutItsManifestIsNotServed", "TestCopiesNoCheckReadsAreNotServed", "TestFilesStoredUnderAnotherSpellingAreNotServed", "TestSidecarWrittenAfterTheCheckIsServedOnlyIfItMatches"}},
		{"./internal/storage", []string{"TestWriteArtifact_RemovesStaleSidecarsWhenPayloadShrinks", "TestReplaceArtifactNeverLeavesOldSidecars", "TestConvertKeepsChat", "TestDecodesTo", "TestJSONEngineFallsBackFromBrokenGzipToPlainJSON", "TestConvertedV1ProtobufPreservesPlayerUIDAcrossRespawnGroups"}},
		{"./internal/ingestion", []string{"TestExportV2AsV1JSONMatchesSessionConversion", "TestExportV2AsV1JSONErrorsAndCancellation", "TestExportV2AsV1JSONRepairsHistoricalReconnectBounds", "TestRedactStoredChatMasksV2ManifestAndCopy", "TestRedactStoredChatRewritesStaleSidecars", "TestRedactStoredChatStreamsLargeRecordings", "TestMaskJSONChatRefusesWhatIsNotJSON", "TestRedactStoredChatChecksSidecarsWithoutAManifest", "TestRedactJSONFileReadsToTheEnd"}},
		{"ui", []string{
			"src/data/decoders/__tests__/streamingV2Compatibility.test.ts",
			"src/data/decoders/__tests__/jsonDecoder.test.ts",
			"src/data/decoders/__tests__/protobufDecoder.test.ts",
			"src/data/decoders/__tests__/protobufDecoderV2.test.ts",
			"src/data/__tests__/chunkManager.test.ts",
			"src/pages/recording-playback/__tests__/snapshotReplay.integration.test.ts",
			"src/pages/recording-playback/__tests__/convertedCombat.integration.test.ts",
			"src/pages/recording-playback/__tests__/nativeReconnect.integration.test.ts",
			"src/pages/recording-playback/__tests__/UnitsTab.test.tsx",
			"src/pages/recording-playback/__tests__/convertedChat.integration.test.ts",
			"src/pages/recording-playback/__tests__/loadRecording.test.ts",
			"src/pages/recording-playback/__tests__/protobufFallback.integration.test.ts",
			"src/pages/recording-playback/__tests__/transmissionSidecars.integration.test.tsx",
			"src/playback/__tests__/wholeMissionAnalysis.test.ts",
		}},
	}},
	{"map-boundary", "Map import cleanup and failure state, event reconnect, and CDN fallback", []testStep{
		{"./internal/server", []string{"TestImportMapToolZip_NotZip", "TestAgentImportsMapsOnlyFromTheirDirectory", "TestMapToolEventStream_Unauthorized", "TestMapToolEventStream_QueryToken"}},
		{"./internal/maptool", []string{"TestExtractZip_ZipSlipRejected", "TestJobManager_SubmitWithCleanup", "TestJobManager_PipelineError_WritesErrorJSON"}},
		{"ui", []string{"src/data/__tests__/apiClient.test.ts", "src/pages/map-manager/__tests__/useMapToolEvents.test.ts"}},
	}},
	{"startup", "Config and dependency failures, plus startup and shutdown wiring with fakes", []testStep{
		{"./internal/server", []string{"TestSettingsKeepSQLiteOutsideServedDirectories", "TestGeneratedSigningKeyStaysOutOfTheDatabase", "TestSigningKeyStoredInTheDatabaseIsRetired", "TestUntrustedSigningKeyFileIsReplaced", "TestSessionSecretCannotReuseViewerCredentials", "TestViewerPasswordCannotBeTheProducerSecret", "TestAgentShutdownWaitsForOutstandingAdmissions"}},
		{"./cmd/ocap-webserver", []string{"TestRunApp_EarlyErrors", "TestRunApp_FullPaths", "TestRunApp_RecoversInterruptedConversionWithoutTheLoop", "TestRunApp_RecoversInterruptedConversionBeforeServingWithTheLoop", "TestRunApp_DrainsCompletingAgentJob", "TestRunApp_StartsFromAnSQLiteURI"}},
	}},
}
