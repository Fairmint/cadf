/**
 * `@fairmint/cadf/core`: the item format and its cryptography, shared by
 * publishers and verifiers: types, canonical JSON (RFC 8785), item ids,
 * hashing, the Merkle tree, the history log, and item signing and
 * verification (Ed25519 and ML-DSA-65). Runs in a browser: no Node.js built-in.
 *
 * @module @fairmint/cadf/core
 */
export {
  ALGORITHM_SIZES,
  isSignatureAlgorithm,
  SIGNATURE_ALGORITHMS,
  type SignatureAlgorithm,
} from "./algorithms.js";
export { fromBase64, HASH_HEX_RE, sha256Hex, toBase64, utf8 } from "./bytes.js";
export {
  type CadfJson,
  type CanonicalizeOptions,
  CanonicalJsonError,
  canonicalBytes,
  canonicalize,
  type JsonPrimitive,
  type JsonValue,
  parseStrictJson,
} from "./canonical-json.js";
export {
  type AnchorCheck,
  type Commitment,
  type CommittedLeaf,
  commitItems,
  compareItemIds,
  fullModeEntry,
  hashedForm,
  hashedText,
  ITEM_SIGNATURE_DOMAIN,
  itemLeafHash,
  makeItemId,
  signItem,
  signingInput,
  stampAnchor,
  verifyItemAnchor,
  verifyItemSignature,
} from "./item.js";
export { ed25519RawFromSpki, mlDsa65RawFromSpki, signingKeyIdFor } from "./keys.js";
export {
  consistencyProof,
  type LogEntry,
  logEntryBytes,
  logInclusionPath,
  logLeafHash,
  logRoot,
  verifyConsistency,
  verifyLogInclusion,
} from "./log.js";
export {
  inclusionPath,
  leafHash,
  merkleRoot,
  type PathStep,
  paddingLeafHash,
  rootFromPath,
  type Side,
  verifyInclusion,
} from "./merkle.js";
export {
  ed25519PublicKeyFromSeed,
  ed25519SeedSigner,
  ed25519Verify,
  mlDsa65PublicKeyFromSeed,
  mlDsa65SeedSigner,
  mlDsa65Verify,
  type Signer,
  verifySignature,
} from "./signing.js";
export {
  type Aggregation,
  type Anchor,
  type ArchiveDeclaration,
  type ArchiveDocument,
  type ArchiveSnapshot,
  type Asset,
  type CadfItem,
  DATE_RE,
  DECIMAL_RE,
  type DeclarationHistory,
  DIMENSION_TOKEN_RE,
  type DiscoveryDocument,
  type DiscoveryFeed,
  type Evidence,
  EXTENSION_NAMESPACE_RE,
  FEED_ID_RE,
  type FeedDocument,
  type HashedItem,
  INSTANT_RE,
  type ItemSignature,
  isExtensionKey,
  type LogConsistencyDocument,
  type LogDocument,
  type LogDocumentEntry,
  type LogHead,
  type LogProof,
  METRIC_KEY_RE,
  type MetricKind,
  metricNamespace,
  type Network,
  PROFILE_NAME_RE,
  type Privacy,
  type PublicationMode,
  type PublisherInfo,
  type Release,
  type SigningKey,
  type Source,
  SPEC_VERSION,
  type Supersession,
  TIMESTAMP_RE,
  type Trust,
  UINT_RE,
} from "./types.js";
