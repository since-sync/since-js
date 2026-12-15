// The public face of the package. Everything exported here is safe to bundle for
// a phone (React Native): it never reaches node:crypto, node:net or node:dgram.
// Code that needs Node (sockets, the test kit, in-memory links) is in ./node.ts.

export { LinkManager } from "./manager/index.js";
export type { LinkManagerOptions } from "./manager/index.js";

export { StreamLink } from "./stream/streamLink.js";
export type { StreamLinkOptions } from "./stream/streamLink.js";
export type {
  ByteSocket,
  Discovery,
  DiscoveryEvents,
  StreamAddress,
  StreamListener,
  StreamTransport,
} from "./stream/types.js";

export { BleLink } from "./ble/ble-link.js";
export type { BleAddress, BleLinkOptions } from "./ble/ble-link.js";
export type { BleConnection, BleRadio, RadioState, SeenDevice } from "./ble/radio.js";
export {
  ADVERT_CHAR_UUID,
  CHARACTERISTIC_UUIDS,
  RX_CHAR_UUID,
  SERVICE_UUID,
  TX_CHAR_UUID,
} from "./ble/constants.js";
export type { BleCharacteristic } from "./ble/constants.js";

export {
  ADVERT_LENGTH,
  ADVERT_VERSION,
  PEER_LENGTH,
  TAG_LENGTH,
  decodeAdvert,
  encodeAdvert,
  matchTag,
  newAdvert,
  peerHex,
  tagsEqual,
} from "./wire/advert.js";
export type { RandomBytes, Sha256 } from "./wire/advert.js";

export { systemClock } from "./clock.js";
export type { Clock } from "./clock.js";
