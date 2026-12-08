/** The label of a builder Cube: its value is the spec hash. The builder never has the label `sandbox`, so `up` cannot adopt it. */
export const BUILDER_LABEL = "sandbox-builder";
/** The id that binds a builder to the SSH key that made it and to that one Cube. */
export const BUILDER_ID_LABEL = "sandbox-builder-id";
/** The label of a builder Cube and of its template: the spec hash. */
export const SPEC_HASH_LABEL = "spec-hash";

/** The labels that make a Cube a builder or a template. A spec may not set them. */
export const RESERVED_BUILDER_LABELS: readonly string[] = [BUILDER_LABEL, BUILDER_ID_LABEL, SPEC_HASH_LABEL];
