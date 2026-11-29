# Protobuf schemas

- Check the recording version and every writer and decoder that uses the changed field. Preserve field numbers, wire types, defaults, and presence semantics for stored recordings.
- Use the [generation instructions](../../CONTRIBUTING.md#protobuf-schema-changes). Review generated changes alongside their schemas and run the `playback-delivery` case from the [testkit](../../testkit/README.md).
