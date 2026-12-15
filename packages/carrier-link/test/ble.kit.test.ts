import { BleLink } from "../src/ble/index.js";
import { FakeBleWorld, ManualClock } from "../src/ble/testing.js";
import { linkTestKit } from "../src/testing/index.js";

// Two Bluetooth links on a fake radio world. The clock never moves, which is
// fine: nothing in the kit waits for a timer.
linkTestKit("BleLink", () => {
  const world = new FakeBleWorld();
  const clock = new ManualClock();
  const make = (id: string) => new BleLink({ radio: world.addRadio(id), clock });
  return { a: make("a"), b: make("b") };
});
