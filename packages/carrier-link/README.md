# @since-sync/carrier-link

Lets devices that have no network sync through devices that pass by.

Picture a haul truck deep in a mine, a tablet in a basement, or a phone out of signal. None of them can reach your server. But two of them can meet, and a third can walk past. This package is the part that finds those nearby devices and opens a plain two-way connection to each one, using Bluetooth, direct Wi-Fi, or a Wi-Fi network if one happens to be there. The Since client then uses that connection to hand data along. You do not write any connection code.

What this package does: finds nearby devices that run the same app against the same database, connects to them, and moves whole messages in order.

What it does not do: decide what to send, when to sync, or who to trust. It holds no keys, no tokens and no data. The Since client encrypts everything before it reaches this package, so a link only ever carries scrambled bytes.

## Status: read this first

Honest summary of where this stands:

- The logic is written and tested: finding peers, choosing the best link, one connection per pair, message framing, Bluetooth packet cutting, failure handling.
- The tests run on fakes and on real sockets on one computer (a fake Bluetooth world, an in-memory link, TCP over the loopback address).
- **The radio adapters for iOS and Android are not written yet.** Bluetooth on a phone needs a small piece of Swift (CoreBluetooth) and Kotlin (android.bluetooth) that implements the `BleRadio` interface. Direct Wi-Fi and Bonjour/NSD discovery need the same kind of native piece behind the `Discovery` and `StreamTransport` interfaces.
- **Nothing here has run on a real phone.** Real radios will behave differently from the fakes (connection limits, background rules, packet sizes, pairing quirks). Expect to find problems on first contact.
- `client.useLinks(...)` does not exist yet. See below.

Until the adapters exist, the only link you can run for real is the same-network link on a computer (Node).

## Install

```
npm install @since-sync/carrier-link
```

The package is still private and in development, so for now it lives in the Since repository next to the client. It needs `@since-sync/client` (a peer dependency).

There are two entry points:

| Import | Use it from | Contains |
| --- | --- | --- |
| `@since-sync/carrier-link` | Your app (React Native, iOS, Android) | `LinkManager`, `StreamLink`, `BleLink`, the `BleRadio` interface, `matchTag` and the other advert helpers, `Clock` |
| `@since-sync/carrier-link/node` | Servers, tools, tests | Everything above, plus code that needs Node: `NodeTcpTransport`, `UdpBeaconDiscovery`, `nodeSha256`, `MemoryLink` and the link test kit |

The first entry never loads `node:crypto`, `node:net` or `node:dgram`, so a phone bundle stays clean. A test in this package checks that.

## Turning it on

One call registers the links with the core:

```ts
// Coming with the core's carrying support. Not available yet.
client.useLinks(carrierLinks());
```

That is all an app developer should have to write. `carrierLinks()` will build the links that fit the device and start and stop them with the app. You still add the permissions below yourself. Until then you can build a `LinkManager` yourself (see the tests in `test/e2e.test.ts`), but the core has no way to take it yet.

## The links

| Link | Needs a network? | Works between | Speed | When it is used |
| --- | --- | --- | --- | --- |
| Bluetooth LE (`BleLink`) | No | Any two phones or tablets | Slow (tens of KB per second) | Always on. It finds peers and carries small exchanges. The one link that works everywhere. |
| Direct Wi-Fi (`StreamLink`) | No | Apple to Apple, Android to Android | Fast | When both devices support it, for big exchanges. Bluetooth finds the peer, Wi-Fi moves the bulk. Adapter not written. |
| Same network (`StreamLink`) | Yes | Anything on one Wi-Fi or wired network | Fast | A bonus in depots, offices and site boxes. Never required. |
| Custom | Up to you | Up to you | | Anything you write that implements `Link`. |
| Memory (`MemoryLink`) | None | Same process | Instant | Tests only. |

Every link has a priority. When a device is reachable on several links at once, the manager connects on the highest priority one and tries the next one if that fails. There is only ever one connection per pair of devices. If a connection breaks, the manager reconnects on the best link that still works. It does not move a working connection to a faster link.

## Permissions

Your app must declare these, and must show people a reason. Without them the link reports itself unavailable with a plain reason and the other links keep working.

### iOS (Info.plist)

| Key | What it is for | Sample sentence to show users |
| --- | --- | --- |
| `NSBluetoothAlwaysUsageDescription` | Finding and talking to nearby devices over Bluetooth | "Uses Bluetooth to share your work with nearby devices when there is no network." |
| `NSLocalNetworkUsageDescription` | Finding and talking to devices on the same Wi-Fi or over direct Wi-Fi | "Finds nearby devices on your Wi-Fi so your work can sync between them without the internet." |
| `NSBonjourServices` | The list of services the app looks for. Add the single entry `_since-carry._tcp`. | None. People never see this one; iOS shows the local network sentence above instead. |

```xml
<key>NSBonjourServices</key>
<array>
  <string>_since-carry._tcp</string>
</array>
```

### Android (AndroidManifest.xml)

| Permission | What it is for | Sample sentence for your own explanation screen |
| --- | --- | --- |
| `BLUETOOTH_SCAN` | Looking for nearby devices | "Looks for nearby devices running this app so your work can sync without the internet." |
| `BLUETOOTH_ADVERTISE` | Letting nearby devices find this one | "Lets nearby devices running this app find this phone." |
| `BLUETOOTH_CONNECT` | Connecting to a device that was found | "Connects to nearby devices to send and receive your work." |
| `NEARBY_WIFI_DEVICES` | Direct Wi-Fi between devices | "Connects directly to nearby devices over Wi-Fi to move larger amounts of work quickly." |
| Location (`ACCESS_FINE_LOCATION`), **Android 11 and older only** | Older Android versions will not scan for Bluetooth without it | "Android needs this permission to find nearby devices. Your location is not used or stored." |

Android shows its own fixed text in the permission dialog, so the sample sentences go on your own screen shown just before you ask. The four Bluetooth and Wi-Fi permissions are asked at run time. Scope the location permission to old versions with `android:maxSdkVersion="30"`.

The radio adapters are not written yet, so the final list may grow a little when they are.

## One database name, one app id

Two devices connect only if they were set up with the same:

- `appId`: a name you choose for your app, for example `com.acme.mines`
- server: the server the app syncs with
- database name

The package turns these into an 8-byte tag (a hash) that every device announces. A device that announces a different tag is ignored on every link: it is never connected to, on any link. The tag is only a filter. The real security is the certificate check the core makes after connecting.

**Android and iOS caveat:** the two systems name an app differently (a package name on Android, a bundle identifier on iOS), and the two names are often not the same string. Do not use the platform's own id as `appId`. Pick one string and put the same one in the Android build and the iOS build. If they differ by even one character, an Android device and an iOS device will not see each other, with no error to tell you why. The same goes for the database name: it must be spelled the same on every platform.

## Writing your own link

Any other way of reaching nearby devices (a radio module, a serial cable, a hotspot you manage) is a `Link`. It announces our advert, reports matching peers it sees, and opens channels that move whole messages.

```ts
import type { Advert, Channel, Link, LinkEvents, PeerSighting } from "@since-sync/client";

class MyLink implements Link {
  readonly name = "my-radio"; // short and stable
  readonly priority = 15; // higher wins when a peer is reachable on several links
  readonly maxMessage = 64 * 1024; // send() refuses anything larger

  async start(advert: Advert, events: LinkEvents): Promise<void> {
    // Start announcing `advert` (25 bytes: use encodeAdvert) and listening.
    // For each nearby device whose advert tag equals advert.tag, call:
    //   events.found({ peer: hexOfTheirPeerBytes, link: this.name, address: anythingYouNeed });
    // Never report a device with a different tag, or yourself.
    // When someone connects to you, call events.incoming(channel).
    // If the radio is off or refused, call events.unavailable("Why, in plain words").
  }

  async stop(): Promise<void> {
    // Stop announcing and listening, close every channel, clear every timer.
  }

  async connect(sighting: PeerSighting): Promise<Channel> {
    // Open a connection to the device in sighting.address and return a Channel.
    throw new Error("not written yet");
  }
}
```

A `Channel` must follow these rules, all of which the link test kit checks:

- Messages arrive whole and in order. A message is 1 byte up to `maxMessage`. An empty message is refused: `send` rejects and the channel stays open.
- `send` resolves when the bytes have been handed to the radio or socket, so a slow radio slows the sender down.
- `onClose` is called exactly once, with an error if the connection broke. If the handler is set after the channel has already closed, it is still called, straight away.
- Closing one side closes the other. `stop()` closes every channel.

To check your link, run the kit from a test file (Node only):

```ts
import { linkTestKit } from "@since-sync/carrier-link/node";

linkTestKit("MyLink", async () => ({ a: new MyLink(), b: new MyLink() }));
```

The factory gives two links that can reach each other. It runs again for every test.

## Where things are

| Folder | What it holds |
| --- | --- |
| `src/wire/` | The advert, message framing over a byte stream, and packet cutting for Bluetooth. Shared by all links. |
| `src/manager/` | `LinkManager`: runs every link, one connection per peer, best link first, back-off. |
| `src/stream/` | `StreamLink`: a link over any discovery plus byte stream. |
| `src/ble/` | `BleLink`: a link over Bluetooth LE, written against the `BleRadio` interface. |
| `src/testing/` | `MemoryLink` and the link test kit. |
| `src/clock.ts` | The one `Clock` type that lets tests run without waiting. |

Design notes are in `docs/carrier-link-design.md` at the repository root. Each of `ble/` and `stream/` has its own README.

Run the tests with `npm test` in this folder.
