# Carrier link helper: system design

Scope: the package `@since-sync/carrier-link`. The full carrying design (edits, receipts, signed rows, rules, trust) lives in the server repository under `docs/design/carrier.md`. This page covers only how devices find each other and move bytes.

## 1. What it must do

- Find nearby devices running the same app against the same server and database, **with no network around**: no router, no access point, no internet. That is the reason the package exists.
- Open a two-way connection and move whole messages, in order, for the core.
- Do it without the developer writing any connection code.
- Hold nothing: no tokens, keys, rules or data. The core encrypts; the link carries ciphertext.

Not its job: deciding what to send, when to sync, who is trusted.

Constraints: phones and tablets on battery; iOS and Android limits on background radio use; visits may last seconds; Bluetooth moves kilobytes per second, direct Wi-Fi megabytes.

## 2. Parts

```
core client (@since-sync/client)
   |  Advert, LinkSet, Channel          src/link.ts in the core
   v
LinkManager                              runs every link, one connection per peer
   |            |             |
 BleLink    WifiDirectLink   LanLink     MemoryLink (tests)
   |            |             |
 GATT       peer-to-peer     same network
 chunks     Wi-Fi + streams  + streams
   \____________|_____________/
        frames (length-prefixed messages)
```

| Part | What it does |
| --- | --- |
| `wire/` | The advert (match tag, peer id), message framing over a byte stream, chunking over small packets. |
| `manager/` | Runs all links at once. Reports each peer once. Picks the best link per peer. Decides who dials. Limits and backoff. |
| `stream/` | A link over any transport that gives discovery plus a byte stream. Used by direct Wi-Fi and by the same-network case. |
| `ble/` | A link over Bluetooth Low Energy: advertise, scan, connect, chunk messages to the packet size. |
| `testing/` | `MemoryLink` and the link test kit every link must pass. |

## 3. The links

| Link | Needs a network? | Works between | Speed | Role |
| --- | --- | --- | --- | --- |
| Bluetooth LE | No | Any two phones or tablets | Slow (tens of KB/s) | Always on. Finds peers and carries small exchanges. The one link that works everywhere. |
| Direct Wi-Fi | No | Apple to Apple (peer-to-peer Bonjour), Android to Android (Wi-Fi Aware); across the two where both sides support Wi-Fi Aware | Fast | Used when both devices have it, for large exchanges. Bluetooth finds the peer; Wi-Fi moves the bulk. |
| Same network | Yes | Anything on one Wi-Fi or wired network | Fast | A bonus for depots, offices and site boxes. Never required. |
| Custom | Up to the developer | Up to the developer | | A developer implements `Link` for other hardware. |

Devices without Bluetooth use direct Wi-Fi; devices without either cannot carry.

Direct Wi-Fi and same-network share one implementation (`stream/`): both end in service discovery plus a socket. Only the way the interface comes up differs, and that part is native code per platform.

## 4. The advert

```
version   1 byte
tag       8 bytes   first 8 bytes of SHA-256("since-carry-v1" 0x00 appId 0x00 serverId 0x00 database)
peer      16 bytes  random, new at every start
```

- A device ignores every advert whose tag differs. It never connects to it.
- `peer` is random so a device cannot be followed by its advert. The core learns who the peer really is from its certificate, after connecting.
- 25 bytes fit in a Bluetooth advertisement and in a DNS-SD text record.
- The tag is a filter. Security is the certificate check the core makes.

## 5. Connections

- **One connection per peer.** If a peer is seen on several links, the manager uses the highest priority link that works and falls back to the next on failure.
- **Who dials.** Both sides see each other at once. The side whose `peer` bytes are smaller dials; the other waits. If nothing arrives in a few seconds, it dials anyway.
- **Messages.** A channel delivers whole messages. Over a stream each is prefixed by its length (4 bytes). Over Bluetooth each is cut into packets that fit and put together again, with a sequence number per packet.
- **Limits.** A largest message size per link; a largest number of open connections (3 by default); a pause before retrying a peer that failed, growing each time.
- **Backpressure.** `send` resolves when the bytes are handed over, so the core cannot flood a slow radio.

## 6. Failure handling

| What happens | What the link does |
| --- | --- |
| Peer walks away mid-message | Channel closes with an error. The core's exchange is built to resume or repeat safely. |
| Radio off or permission refused | `unavailable(reason)` for that link; other links keep working. |
| Corrupt or oversized frame | Close the channel. Never guess. |
| App goes to the background | The link stops or slows as the platform requires and resumes in the foreground. No error. |

## 7. Trade-offs

- **Bluetooth for finding, Wi-Fi for bulk** costs two radios and a handover, but nothing else works everywhere and is also fast.
- **Random peer id** means a peer looks new after each restart. Accepted: the core recognises it by certificate.
- **Framing in this package, encryption in the core** keeps keys out of native code and out of the helper, at the price of the helper not being able to tell a bad peer from a bad connection.
- **Same-network link kept** although it is not the purpose: it is the same code as direct Wi-Fi and is the only link that can be tested end to end without phones.

## 8. What needs real devices

The Bluetooth radio code and the direct Wi-Fi bring-up are native (Swift, Kotlin) and cannot be built or run without a Mac, Android tooling and at least two phones. This package is built so that everything above the radio is tested with fakes and a real loopback network, and the native part is a thin adapter under a small interface.

## 9. To revisit

- Wi-Fi Aware between iOS and Android: confirm on real devices before promising it.
- Background behaviour per platform, measured.
- Whether Bluetooth alone is enough for typical exchanges, so direct Wi-Fi can stay optional.
