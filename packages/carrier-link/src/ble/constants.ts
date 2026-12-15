// Fixed identifiers and limits for the Bluetooth LE link.
// The UUIDs were generated once (random, version 4) and must never change:
// devices running different builds find each other by them.

export const SERVICE_UUID = "200cfab6-2a12-4733-bc4c-acec4aee925c";
/** Read: the 25-byte advert. */
export const ADVERT_CHAR_UUID = "1e547ae7-1080-46fa-8c05-ef846fa00293";
/** Write without response: packets from the central to the peripheral. */
export const RX_CHAR_UUID = "7bc2ce8c-1dbe-49cc-ab9e-6fc7710f4baa";
/** Notify: packets from the peripheral to the central. */
export const TX_CHAR_UUID = "37b9b786-53c8-46da-9f70-2bbdc1d3060f";

/** Names the radio interface uses for the three characteristics. */
export type BleCharacteristic = "advert" | "rx" | "tx";

export const CHARACTERISTIC_UUIDS: Record<BleCharacteristic, string> = {
  advert: ADVERT_CHAR_UUID,
  rx: RX_CHAR_UUID,
  tx: TX_CHAR_UUID,
};

/** A characteristic value never carries more than this, whatever the MTU. */
export const MAX_PACKET = 512;
/** Bytes the ATT layer takes from every packet. */
export const ATT_OVERHEAD = 3;
/** The smallest MTU Bluetooth LE allows. */
export const MIN_MTU = 23;

export const ADVERT_LENGTH = 25;
export const TAG_LENGTH = 8;

export const DEFAULT_MAX_MESSAGE = 256 * 1024;
export const DEFAULT_LOST_AFTER_MS = 15_000;
/** How long a device that is not ours is left alone. */
export const NOT_OURS_MS = 10 * 60 * 1000;
