import { MemoryHub } from "../src/testing/index.js";
import { linkTestKit } from "../src/testing/index.js";

linkTestKit("MemoryLink", () => {
  const hub = new MemoryHub();
  return { a: hub.link(), b: hub.link() };
});
