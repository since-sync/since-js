# Bluetooth LE link

`BleLink` is a `Link` over Bluetooth Low Energy. It is written only against the small `BleRadio` interface in `radio.ts`. The native code (Swift CoreBluetooth, Kotlin android.bluetooth) is a thin adapter that implements that interface; it is not part of this package yet.

## GATT layout

Every device is both a peripheral (advertises the service, can be connected to) and a central (scans for the service, connects).

| Item | UUID | Properties | Carries |
| --- | --- | --- | --- |
| Service | `200cfab6-2a12-4733-bc4c-acec4aee925c` | | The Since carry service |
| `advert` | `1e547ae7-1080-46fa-8c05-ef846fa00293` | read | The 25-byte advert (version 1, tag 8, peer 16) |
| `rx` | `7bc2ce8c-1dbe-49cc-ab9e-6fc7710f4baa` | write without response | Packets from the central to the peripheral |
| `tx` | `37b9b786-53c8-46da-9f70-2bbdc1d3060f` | notify | Packets from the peripheral to the central |

The UUIDs were generated once and are pinned in `constants.ts`. Never change them.

The advertisement carries the service UUID and, where the platform allows it, the 8-byte tag as service data for that UUID. The full advert is always readable from `advert`.

## Flow

1. `start` sets the `advert` value, advertises, and scans, all together.
2. A device is seen. If its service data holds a tag that differs, it is ignored without connecting. Otherwise the link connects once and reads `advert`. A different tag (or our own peer) means "not ours": disconnect and leave that radio id alone for 10 minutes. A matching tag means `found`, with the peer hex from the advert and the rssi. The probe connection is kept for up to `probeHoldMs` (10 s) so that `connect` can reuse it.
3. `lost` fires when a peer has not been seen for `lostAfterMs` (15 s). The clock is the shared `Clock` from `../clock.ts`, injected so tests can drive it.
4. `connect(sighting)` (central role) reuses or opens the connection, subscribes to `tx`, and writes its own 25-byte advert as the first message on `rx`. The peripheral side reads that first message, learns the peer, and fires `incoming` with a channel.
5. Messages are cut into packets of at most `mtu - 3` bytes, never more than 512. `send` resolves when the radio has accepted the last packet.

## Packets

```
flags     1 byte   0x01 first, 0x02 last, 0x04 close, 0x08 (with close) closed because of an error
sequence  2 bytes  big endian, counts every packet in one direction, wraps at 65536
data      the rest
```

The packet code is `../wire/chunks.ts`, shared with every link that needs it. Empty messages are refused by `send`. A gap, a repeated first packet, a packet without a start, or a message over the maximum closes the channel with an error. The close packet exists because a peripheral cannot drop a central on every platform: the side that closes tells the other, and a central then disconnects.

## Failure

- Link lost or out of range: both channels close with an error; `lost` follows after `lostAfterMs`.
- Radio off, unauthorized or unsupported: `unavailable` with a plain reason, everything stops, channels close with an error. When the radio is on again the link restarts by itself (and reports `found` again).
- `stop()` closes channels cleanly, stops scanning and advertising, drops every connection, removes every handler and timer.

## Two devices dialing each other

`BleLink` does not decide who dials. If both sides call `connect` at once, each ends with two channels to the other: one it opened as central and one that arrived as incoming. All four are usable. The manager above picks one pair (for example by the smaller peer bytes) and closes the other.

## Notes for the native adapters

- `BleConnection.mtu` and `centralMtu` are the ATT MTU. The link subtracts 3. On iOS, where only the payload size is known, return payload size plus 3.
- `notify` should resolve when the stack accepts the packet (on iOS, when `updateValue` returns true or after `peripheralManagerIsReady`).
- `onDisconnect` is only for drops the link did not ask for.
- Probe connections are held for a few seconds; an adapter that must limit connections can refuse `connect` and the link will retry after `probeRetryMs`.
