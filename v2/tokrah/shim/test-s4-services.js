// S4 real-not-shims shim test: notifications / deep-links / location
// adapters over a fake Sevyn host (execAsync routing to canned CLI
// replies), plus off-device honest behavior. No Hermes, no device.
// Run: node v2/tokrah/shim/test-s4-services.js
"use strict";

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log("  ok: " + name);
  else {
    failures++;
    console.log("FAIL: " + name + (detail ? " " + detail : ""));
  }
}

async function main() {
  // --- off device first (no Sevyn global): S1 honest behavior.
  delete globalThis.Sevyn;
  const N = require("./stub-expo-notifications.js");
  const L = require("./stub-expo-linking.js");
  const Loc = require("./stub-expo-location.js");
  check(
    "off-device notify permission not granted",
    (await N.getPermissionsAsync()).granted === false &&
      (await N.requestPermissionsAsync()).status === "denied",
  );
  check(
    "off-device location rejects, services disabled",
    (await Loc.hasServicesEnabledAsync()) === false &&
      (await Loc.getLastKnownPositionAsync()) === null,
  );
  let locRejected = false;
  try {
    await Loc.getCurrentPositionAsync();
  } catch {
    locRejected = true;
  }
  check("off-device location position rejects (no 0,0)", locRejected);
  check(
    "off-device linking initial null, canOpen http only",
    (await L.getInitialURL()) === null &&
      (await L.canOpenURL("https://example.com")) === true &&
      (await L.canOpenURL("tokrah://chat/1")) === false,
  );

  // --- fake host.
  const calls = [];
  let eventQueue = [];
  let linkQueue = ["tokrah://chat/42"];
  let badge = 0;
  globalThis.Sevyn = {
    appId: "tokrah",
    execAsync: (command) => {
      calls.push(command);
      const reply = (code, obj) => Promise.resolve(code + "\n" + JSON.stringify(obj));
      if (command.startsWith("sevyn notify register"))
        return reply(0, {
          ok: true,
          token: "sevyn-push-v1.xyz",
          relay: "https://push.sevynos.org",
          external: true,
        });
      if (command.startsWith("sevyn notify push")) {
        const title = (command.match(/--title "([^"]*)"/) || [])[1] || "";
        const body = (command.match(/--body "([^"]*)"/) || [])[1] || "";
        const dataB64 = (command.match(/--data-b64 "([^"]*)"/) || [])[1] || "";
        eventQueue.push({
          kind: "remote",
          id: "push-1",
          identifier: "push-1",
          title,
          body,
          dataB64,
          ts: 999,
        });
        return reply(0, { ok: true, app: "tokrah", id: "push-1", delivered: "device" });
      }
      if (command.startsWith("sevyn notify permission"))
        return reply(0, { ok: true, granted: true, status: "granted" });
      if (command.startsWith("sevyn notify request"))
        return reply(0, { ok: true, granted: true, status: "granted" });
      if (command.startsWith("sevyn notify schedule"))
        return reply(0, { ok: true, id: "sched-1", fireAt: 999 });
      if (command.startsWith("sevyn notify list"))
        return reply(0, {
          ok: true,
          scheduled: [
            {
              id: "sched-1",
              title: "Later",
              body: "b",
              dataB64: Buffer.from(JSON.stringify({ room: "42" })).toString("base64"),
              fireAt: 999,
              repeatSec: 0,
            },
          ],
        });
      if (command.startsWith("sevyn notify presented"))
        return reply(0, {
          ok: true,
          presented: [
            {
              id: "n_1",
              identifier: "sched-1",
              title: "Later",
              body: "b",
              dataB64: Buffer.from(JSON.stringify({ room: "42" })).toString("base64"),
              ts: 555,
            },
          ],
        });
      if (command.startsWith("sevyn notify events")) {
        const events = eventQueue;
        eventQueue = [];
        return reply(0, { ok: true, events });
      }
      if (command.startsWith("sevyn notify last-response"))
        return reply(0, {
          ok: true,
          response: {
            kind: "response",
            id: "n_1",
            identifier: "sched-1",
            title: "Later",
            body: "b",
            dataB64: Buffer.from(JSON.stringify({ room: "42" })).toString("base64"),
            ts: 556,
          },
        });
      if (command.startsWith("sevyn notify badge")) {
        const m = command.match(/--set (\d+)/);
        if (m) badge = parseInt(m[1], 10);
        return reply(0, { ok: true, badge });
      }
      if (command.startsWith("sevyn notify dismiss")) return reply(0, { ok: true });
      if (command.startsWith("sevyn notify cancel"))
        return reply(0, { ok: true, removed: 1 });
      if (command.startsWith("sevyn open poll")) {
        const urls = linkQueue;
        linkQueue = [];
        return reply(0, { ok: true, urls });
      }
      if (command.startsWith("sevyn open can"))
        return reply(0, {
          ok: true,
          canOpen: command.includes("tokrah://"),
          handler: "tokrah",
        });
      if (command.startsWith("sevyn open "))
        return command.includes("nosuchapp://")
          ? reply(1, { ok: false, error: "no SevynOS handler for URL scheme: nosuchapp" })
          : reply(0, { ok: true, app: "tokrah", launched: true });
      if (command.startsWith("sevyn location permission"))
        return reply(0, { ok: true, granted: true, status: "granted" });
      if (command.startsWith("sevyn location request"))
        return reply(0, { ok: true, granted: true, status: "granted" });
      if (command.startsWith("sevyn location get"))
        return reply(0, {
          ok: true,
          latitude: 41.7658,
          longitude: -72.6734,
          accuracy: 25000,
          source: "ip",
          city: "Hartford",
          region: "Connecticut",
          country: "United States",
          ts: 777,
        });
      if (command.startsWith("sevyn location last"))
        return reply(0, { ok: true, fix: null });
      if (command.startsWith("sevyn location status"))
        return reply(0, { ok: true, enabled: true, source: "ip" });
      if (command.startsWith("sevyn location reverse"))
        return reply(0, {
          ok: true,
          address: { city: "Hartford", region: "Connecticut", country: "United States" },
        });
      if (command.startsWith("sevyn location geocode"))
        return reply(0, {
          ok: true,
          results: [{ latitude: 41.7658, longitude: -72.6734, name: "Hartford" }],
        });
      return reply(1, { ok: false, error: "unknown command: " + command });
    },
  };

  // Notifications over the daemon surface.
  check(
    "notify permission granted via host",
    (await N.requestPermissionsAsync()).granted === true,
  );
  // Push relay: unreachable relay rejects loud (never a fake token);
  // a reachable relay mints ExponentPushToken[sevyn-...] and the
  // poller delivers queued remote notifications through
  // `sevyn notify push` (banner + remote event -> received listener).
  process.env.SEVYN_PUSH_RELAY_URL = "https://relay.test";
  const relayCalls = [];
  let relayDown = true;
  let relayQueue = [
    { id: "r1", title: "Remote hi", body: "from relay", data: { room: "9" } },
  ];
  globalThis.fetch = (url, opts) => {
    relayCalls.push(url);
    if (relayDown) return Promise.reject(new Error("connect refused"));
    const payload = JSON.parse(opts.body);
    const json = (obj) =>
      Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify(obj)),
      });
    if (url === "https://relay.test/register") {
      check(
        "relay register carries app + device token",
        payload.appId === "tokrah" && payload.deviceToken === "sevyn-push-v1.xyz",
        JSON.stringify(payload),
      );
      return json({ ok: true, expoPushToken: "ExponentPushToken[sevyn-abc123]" });
    }
    if (url === "https://relay.test/poll") {
      const notifications = relayQueue;
      relayQueue = [];
      return json({ ok: true, notifications });
    }
    return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve("{}") });
  };
  let pushRejected = false;
  try {
    await N.getExpoPushTokenAsync();
  } catch (e) {
    pushRejected = e.code === "ERR_SEVYNOS_PUSH_RELAY";
  }
  check("expo push token rejects loud when relay unreachable", pushRejected);
  relayDown = false;
  const expoToken = await N.getExpoPushTokenAsync();
  check(
    "expo push token from relay registration",
    expoToken.type === "expo" && expoToken.data === "ExponentPushToken[sevyn-abc123]",
    JSON.stringify(expoToken),
  );
  await new Promise((r) => setTimeout(r, 50));
  check(
    "relay poll delivered via sevyn notify push",
    calls.some((c) => c.startsWith("sevyn notify push")),
    calls.join(" | "),
  );
  const relayReceived = [];
  const relaySub = N.addNotificationReceivedListener((n) => relayReceived.push(n));
  await new Promise((r) => setTimeout(r, 50));
  check(
    "relay remote notification reached received listener",
    relayReceived.length === 1 &&
      relayReceived[0].request.content.title === "Remote hi" &&
      relayReceived[0].request.content.data.room === "9",
    JSON.stringify(relayReceived),
  );
  relaySub.remove();
  check(
    "relay poll drained (second poll delivers nothing new)",
    (await N.__sevynPollRelayOnce()) === 0,
  );
  delete process.env.SEVYN_PUSH_RELAY_URL;
  const deviceToken = await N.getDevicePushTokenAsync();
  check(
    "device push token from on-device registry",
    deviceToken.type === "sevyn" && deviceToken.data === "sevyn-push-v1.xyz",
  );

  const receivedEvents = [];
  const responseEvents = [];
  const sub1 = N.addNotificationReceivedListener((n) => receivedEvents.push(n));
  const sub2 = N.addNotificationResponseReceivedListener((r) => responseEvents.push(r));
  const id = await N.scheduleNotificationAsync({
    identifier: "sched-1",
    content: { title: "Later", body: "b", data: { room: "42" } },
    trigger: { seconds: 3600 },
  });
  check("schedule returns identifier", id === "sched-1");
  check(
    "schedule command carries data + trigger",
    calls.some(
      (c) =>
        c.startsWith("sevyn notify schedule") &&
        c.includes("--data-b64") &&
        c.includes("--in 3600"),
    ),
    calls.join(" | "),
  );
  const scheduled = await N.getAllScheduledNotificationsAsync();
  check(
    "scheduled list decodes data",
    scheduled.length === 1 && scheduled[0].content.data.room === "42",
  );
  const presented = await N.getPresentedNotificationsAsync();
  check(
    "presented list with identifier + data",
    presented.length === 1 &&
      presented[0].request.identifier === "sched-1" &&
      presented[0].request.content.data.room === "42",
  );
  check(
    "badge set/get roundtrip",
    (await N.setBadgeCountAsync(3)) === true && (await N.getBadgeCountAsync()) === 3,
  );
  await N.dismissNotificationAsync("sched-1");
  check(
    "dismiss reaches host",
    calls.some((c) => c.startsWith("sevyn notify dismiss")),
  );

  // Event delivery: queue presented + response, wait one poll cycle
  // (listener registration already polled; force via re-register).
  eventQueue = [
    {
      kind: "presented",
      id: "n_1",
      identifier: "sched-1",
      title: "Later",
      body: "b",
      dataB64: Buffer.from(JSON.stringify({ room: "42" })).toString("base64"),
      ts: 555,
    },
    {
      kind: "response",
      id: "n_1",
      identifier: "sched-1",
      title: "Later",
      body: "b",
      dataB64: Buffer.from(JSON.stringify({ room: "42" })).toString("base64"),
      ts: 556,
    },
  ];
  const sub3 = N.addNotificationReceivedListener(() => {});
  await new Promise((r) => setTimeout(r, 50));
  check(
    "presented event delivered to listener",
    receivedEvents.length === 1 && receivedEvents[0].request.content.data.room === "42",
    JSON.stringify(receivedEvents),
  );
  check(
    "response event delivered to listener",
    responseEvents.length === 1 &&
      responseEvents[0].notification.request.identifier === "sched-1",
  );
  const last = await N.getLastNotificationResponseAsync();
  check(
    "last response available",
    last && last.notification.request.identifier === "sched-1",
  );
  sub1.remove();
  sub2.remove();
  sub3.remove();

  // Deep links.
  const linkEvents = [];
  const lsub = L.addEventListener("url", (ev) => linkEvents.push(ev.url));
  await new Promise((r) => setTimeout(r, 50));
  check(
    "initial URL from queue + event delivery",
    (await L.getInitialURL()) === "tokrah://chat/42" &&
      linkEvents.includes("tokrah://chat/42"),
    JSON.stringify(linkEvents),
  );
  check("getLinkingURL sync cache", L.getLinkingURL() === "tokrah://chat/42");
  check(
    "canOpenURL registry truth",
    (await L.canOpenURL("tokrah://x")) === true &&
      (await L.canOpenURL("nosuchapp://x")) === false,
  );
  await L.openURL("tokrah://chat/7");
  let openRejected = false;
  try {
    await L.openURL("nosuchapp://x");
  } catch {
    openRejected = true;
  }
  check("openURL registered ok, unregistered rejects", openRejected);
  lsub.remove();

  // Location.
  check(
    "location permission granted via host",
    (await Loc.requestForegroundPermissionsAsync()).granted === true,
  );
  check(
    "background location honestly denied",
    (await Loc.requestBackgroundPermissionsAsync()).granted === false,
  );
  const pos = await Loc.getCurrentPositionAsync();
  check(
    "position honest accuracy + source",
    pos.coords.latitude === 41.7658 &&
      pos.coords.accuracy === 25000 &&
      pos.source === "ip" &&
      pos.city === "Hartford",
    JSON.stringify(pos),
  );
  check("services enabled via host", (await Loc.hasServicesEnabledAsync()) === true);
  const watched = [];
  const wsub = await Loc.watchPositionAsync({ timeInterval: 5000 }, (p) =>
    watched.push(p),
  );
  await new Promise((r) => setTimeout(r, 50));
  check("watch delivers a fix", watched.length >= 1);
  wsub.remove();
  const rev = await Loc.reverseGeocodeAsync({ latitude: 41.7, longitude: -72.6 });
  check("reverse geocode city", rev[0].city === "Hartford");
  const geo = await Loc.geocodeAsync("Hartford");
  check("geocode latitude", geo[0].latitude === 41.7658);
  let headingRejected = false;
  try {
    await Loc.getHeadingAsync();
  } catch {
    headingRejected = true;
  }
  check("heading honest reject (no compass)", headingRejected);

  delete globalThis.Sevyn;
  if (failures > 0) {
    console.log(failures + " S4 shim test failures");
    process.exit(1);
  }
  console.log("all S4 shim tests passed");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
