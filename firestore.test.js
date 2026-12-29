const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require("@firebase/rules-unit-testing");
const { test, before, after, beforeEach } = require("node:test");
const fs = require("node:fs");

let testEnv;
const PROJECT_ID = process.env.GCP_PROJECT || "demo-no-project";
const ALICE_UID = "alice_123";
const BOB_UID = "bob_456";

const [emulatorHost, emulatorPortStr] = (process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8085").split(":");
const emulatorPort = parseInt(emulatorPortStr, 10);

function validAppDataPayload(uid, ts = new Date(Date.now() - 2000)) {
  return {
    userId: uid,
    languageCode: "pt-BR",
    useCorsProxy: false,
    corsProxyPrefix: "https://corsproxy.io/?url=",
    activeProfileId: "profile_default",
    addons: [
      {
        manifestUrl: "https://v3-cinemeta.strem.io/manifest.json",
        baseUrl: "https://v3-cinemeta.strem.io",
        enabled: true,
        defaultAddon: true,
        manifest: {
          id: "com.linvo.cinemeta",
          name: "Cinemeta",
          version: "3.0.14",
        },
      },
    ],
    createdAt: ts,
    updatedAt: ts,
  };
}

function validProfilePayload(uid, name = "Principal", ts = new Date(Date.now() - 2000)) {
  return {
    userId: uid,
    name,
    avatarId: "movie",
    darkMode: true,
    accentColorArgb: 0xFFE50914,
    backgroundColorArgb: 0xFF0A0A0E,
    favorites: [],
    continueWatching: [],
    createdAt: ts,
    updatedAt: ts,
  };
}

before(async () => {
  const rules = fs.readFileSync("./firestore.rules", "utf8");
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules,
      host: emulatorHost,
      port: emulatorPort,
    },
  });
});

after(async () => {
  if (testEnv) await testEnv.cleanup();
});

beforeEach(async () => {
  if (testEnv) await testEnv.clearFirestore();
});

test("Unauthenticated user cannot read or write appData or profiles", async () => {
  const db = testEnv.unauthenticatedContext().firestore();
  await assertFails(db.collection("users").doc(ALICE_UID).collection("appData").doc("state").get());
  await assertFails(db.collection("users").doc(ALICE_UID).collection("appData").doc("state").set(validAppDataPayload(ALICE_UID)));
  await assertFails(db.collection("users").doc(ALICE_UID).collection("profiles").get());
  await assertFails(db.collection("users").doc(ALICE_UID).collection("profiles").doc("p1").set(validProfilePayload(ALICE_UID)));
});

test("Owner can create, read, partially update, and list appData", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const docRef = aliceDb.collection("users").doc(ALICE_UID).collection("appData").doc("state");
  const created = new Date(Date.now() - 10000);

  await assertSucceeds(docRef.set(validAppDataPayload(ALICE_UID, created)));
  await assertSucceeds(docRef.get());
  await assertSucceeds(aliceDb.collection("users").doc(ALICE_UID).collection("appData").get());

  await assertSucceeds(
    docRef.update({
      languageCode: "en",
      activeProfileId: "profile_2",
      updatedAt: new Date(Date.now() - 500),
    })
  );

  // Immutable createdAt cannot change
  await assertFails(
    docRef.update({
      createdAt: new Date(Date.now() - 100),
      updatedAt: new Date(Date.now() - 100),
    })
  );

  // Shadow/ghost field rejected
  await assertFails(
    docRef.update({
      isAdmin: true,
      updatedAt: new Date(Date.now() - 100),
    })
  );

  // Invalid language enum rejected
  await assertFails(
    docRef.update({
      languageCode: "fr",
      updatedAt: new Date(Date.now() - 100),
    })
  );

  // Future timestamp rejected
  await assertFails(
    docRef.update({
      updatedAt: new Date(Date.now() + 60000),
    })
  );
});

test("Owner can CRUD viewing profiles and cannot inject invalid fields or spoof owner", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const profileRef = aliceDb.collection("users").doc(ALICE_UID).collection("profiles").doc("prof_1");
  const created = new Date(Date.now() - 10000);

  await assertSucceeds(profileRef.set(validProfilePayload(ALICE_UID, "Caio", created)));
  await assertSucceeds(aliceDb.collection("users").doc(ALICE_UID).collection("profiles").get());

  await assertSucceeds(
    profileRef.update({
      name: "Cinema 4K",
      favorites: [
        {
          id: "tt1375666",
          type: "movie",
          name: "Inception",
        },
      ],
      continueWatching: [
        {
          key: "movie:tt1375666",
          mediaId: "tt1375666",
          mediaType: "movie",
          title: "Inception",
          positionMs: 420000,
          durationMs: 8880000,
          updatedAtMs: Date.now() - 1000,
        },
      ],
      updatedAt: new Date(Date.now() - 500),
    })
  );

  // Cross-user owner spoofing rejected
  await assertFails(
    aliceDb.collection("users").doc(ALICE_UID).collection("profiles").doc("prof_spoof").set(validProfilePayload(BOB_UID))
  );

  // Ghost @DocumentId `id` rejected
  await assertFails(
    aliceDb.collection("users").doc(ALICE_UID).collection("profiles").doc("prof_id").set({
      ...validProfilePayload(ALICE_UID),
      id: "prof_id",
    })
  );

  // Empty name or >30 chars rejected
  await assertFails(profileRef.update({ name: "", updatedAt: new Date(Date.now() - 100) }));
  await assertFails(profileRef.update({ name: "A".repeat(31), updatedAt: new Date(Date.now() - 100) }));

  // Owner can delete profile
  await assertSucceeds(profileRef.delete());
});

test("Cross-user access is strictly denied", async () => {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await db.collection("users").doc(BOB_UID).collection("appData").doc("state").set(validAppDataPayload(BOB_UID));
    await db.collection("users").doc(BOB_UID).collection("profiles").doc("bob_p1").set(validProfilePayload(BOB_UID, "Bob"));
  });

  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  await assertFails(aliceDb.collection("users").doc(BOB_UID).collection("appData").doc("state").get());
  await assertFails(aliceDb.collection("users").doc(BOB_UID).collection("appData").doc("state").update({ languageCode: "es" }));
  await assertFails(aliceDb.collection("users").doc(BOB_UID).collection("profiles").get());
  await assertFails(aliceDb.collection("users").doc(BOB_UID).collection("profiles").doc("bob_p1").delete());
});

test("ID poisoning and catch-all routes are denied", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  await assertFails(aliceDb.collection("users").doc(ALICE_UID).collection("profiles").doc("bad id with spaces!").set(validProfilePayload(ALICE_UID)));
  await assertFails(aliceDb.collection("users").doc(ALICE_UID).collection("other").doc("x").get());
  await assertFails(aliceDb.collection("admins").doc(ALICE_UID).set({ role: "admin" }));
});

function validPendingPairingPayload(offsetCreatedMs = -2000, ttlMs = 10 * 60 * 1000) {
  const now = Date.now();
  return {
    status: "pending",
    createdAt: new Date(now + offsetCreatedMs),
    expiresAt: new Date(now + ttlMs),
  };
}

test("TV pairing: valid pending create, single get allowed, list strictly denied", async () => {
  const tvDb = testEnv.unauthenticatedContext().firestore();
  const code = "X7K-92P";
  const pairRef = tvDb.collection("tv_pairing").doc(code);

  // Create valid pending session
  await assertSucceeds(pairRef.set(validPendingPairingPayload()));

  // Single doc get by exact code succeeds
  await assertSucceeds(pairRef.get());

  // Listing all pairing codes is strictly forbidden (even for signed-in users)
  await assertFails(tvDb.collection("tv_pairing").get());
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  await assertFails(aliceDb.collection("tv_pairing").get());

  // Malformed code rejected
  await assertFails(tvDb.collection("tv_pairing").doc("badcode").set(validPendingPairingPayload()));
  await assertFails(tvDb.collection("tv_pairing").doc("x7k-92p").set(validPendingPairingPayload()));

  // Extra fields on create rejected
  await assertFails(
    tvDb.collection("tv_pairing").doc("ABC-234").set({
      ...validPendingPairingPayload(),
      uid: ALICE_UID,
    })
  );

  // Status must be pending on create
  await assertFails(
    tvDb.collection("tv_pairing").doc("DEF-567").set({
      ...validPendingPairingPayload(),
      status: "approved",
    })
  );

  // Future createdAt rejected
  await assertFails(
    tvDb.collection("tv_pairing").doc("GHI-789").set(validPendingPairingPayload(60000))
  );

  // Expiry > 15m rejected
  await assertFails(
    tvDb.collection("tv_pairing").doc("JKL-234").set(validPendingPairingPayload(-2000, 20 * 60 * 1000))
  );
});

test("TV pairing: signed-in phone approves once with own UID, blocks spoof/unauth/re-approve, allows cleanup delete", async () => {
  const code = "M8N-45Q";
  const tvDb = testEnv.unauthenticatedContext().firestore();
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const bobDb = testEnv.authenticatedContext(BOB_UID).firestore();

  const tvRef = tvDb.collection("tv_pairing").doc(code);
  const aliceRef = aliceDb.collection("tv_pairing").doc(code);
  const bobRef = bobDb.collection("tv_pairing").doc(code);

  await assertSucceeds(tvRef.set(validPendingPairingPayload()));

  // Unauthenticated approval rejected
  await assertFails(
    tvRef.update({
      status: "approved",
      uid: ALICE_UID,
      email: "alice@example.com",
      approvedAt: new Date(Date.now() - 500),
    })
  );

  // UID spoofing rejected
  await assertFails(
    aliceRef.update({
      status: "approved",
      uid: BOB_UID,
      email: "bob@example.com",
      approvedAt: new Date(Date.now() - 500),
    })
  );

  // Oversized displayName rejected
  await assertFails(
    aliceRef.update({
      status: "approved",
      uid: ALICE_UID,
      displayName: "A".repeat(121),
      approvedAt: new Date(Date.now() - 500),
    })
  );

  // Valid signed-in approval succeeds
  await assertSucceeds(
    aliceRef.update({
      status: "approved",
      uid: ALICE_UID,
      email: "alice@example.com",
      displayName: "Alice",
      photoURL: "https://example.com/alice.png",
      approvedAt: new Date(Date.now() - 500),
    })
  );

  // Re-approval / hijack by Bob strictly denied
  await assertFails(
    bobRef.update({
      status: "approved",
      uid: BOB_UID,
      email: "bob@example.com",
      approvedAt: new Date(Date.now() - 200),
    })
  );

  // TV cleanup delete succeeds
  await assertSucceeds(tvRef.delete());
});

test("TV pairing: expired pending session cannot be approved", async () => {
  const code = "P9R-67T";
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await ctx.firestore().collection("tv_pairing").doc(code).set({
      status: "pending",
      createdAt: new Date(Date.now() - 15 * 60 * 1000),
      expiresAt: new Date(Date.now() - 60 * 1000),
    });
  });

  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  await assertFails(
    aliceDb.collection("tv_pairing").doc(code).update({
      status: "approved",
      uid: ALICE_UID,
      email: "alice@example.com",
      approvedAt: new Date(Date.now() - 500),
    })
  );
});

test("Full appData bundle accepts profiles, favorites, continueWatching, themeColors, settings, tvSyncTokens", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const docRef = aliceDb.collection("users").doc(ALICE_UID).collection("appData").doc("state");
  const now = new Date(Date.now() - 2000);
  const validToken = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcdef";

  await assertSucceeds(
    docRef.set({
      ...validAppDataPayload(ALICE_UID, now),
      profiles: [{ id: "p1", name: "Sala", avatarId: "movie" }],
      favorites: [{ mediaId: "tt123", type: "movie", name: "Test" }],
      continueWatching: [{ entryKey: "movie:tt123", mediaId: "tt123", mediaType: "movie", title: "Test", positionMs: 10000, durationMs: 60000, updatedAtMs: Date.now() - 1000 }],
      themeColors: { darkMode: true, accentColorArgb: 0xFFE50914, backgroundColorArgb: 0xFF0A0A0E },
      settings: { interfaceMode: "TV", tvUiZoom: "ZOOM_80", preferredQuality: "AUTO" },
      tvSyncTokens: [validToken],
      clientUpdatedAtMs: Date.now() - 1000,
      clientOriginId: "phone_01",
    })
  );
});

test("TV bridges: authenticated owner creates, list denied, paired TV reads/updates, uid immutable, owner deletes", async () => {
  const validToken = "ZxYvWuTsRqPoNmLkJiHgFeDcBa9876543210_-fedcba";
  const now = new Date(Date.now() - 2000);
  const basePayload = {
    uid: ALICE_UID,
    active: true,
    languageCode: "pt-BR",
    useCorsProxy: false,
    corsProxyPrefix: "https://corsproxy.io/?url=",
    activeProfileId: "profile_main",
    addons: [],
    profiles: [{ id: "profile_main", name: "Principal", avatarId: "movie" }],
    favorites: [],
    continueWatching: [],
    themeColors: { darkMode: true, accentColorArgb: 0xFFE50914, backgroundColorArgb: 0xFF0A0A0E },
    settings: { interfaceMode: "AUTO", tvUiZoom: "ZOOM_80" },
    clientUpdatedAtMs: Date.now() - 1000,
    clientOriginId: "phone_1",
    createdAt: now,
    updatedAt: now,
  };

  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const bobDb = testEnv.authenticatedContext(BOB_UID).firestore();
  const tvDb = testEnv.unauthenticatedContext().firestore();

  // Short token rejected
  await assertFails(aliceDb.collection("tv_bridges").doc("short_token").set(basePayload));

  // Unauthenticated cannot create bridge
  await assertFails(tvDb.collection("tv_bridges").doc(validToken).set(basePayload));

  // Owner cannot spoof another UID
  await assertFails(aliceDb.collection("tv_bridges").doc(validToken).set({ ...basePayload, uid: BOB_UID }));

  // Owner creates valid bridge
  await assertSucceeds(aliceDb.collection("tv_bridges").doc(validToken).set(basePayload));

  // Enumeration strictly denied
  await assertFails(tvDb.collection("tv_bridges").get());
  await assertFails(aliceDb.collection("tv_bridges").get());

  // Paired TV with exact secret token can read and push live updates
  await assertSucceeds(tvDb.collection("tv_bridges").doc(validToken).get());
  await assertSucceeds(
    tvDb.collection("tv_bridges").doc(validToken).update({
      languageCode: "en",
      clientOriginId: "tv_1",
      clientUpdatedAtMs: Date.now() - 500,
      updatedAt: new Date(Date.now() - 500),
    })
  );

  // Paired TV cannot mutate UID or delete bridge
  await assertFails(
    tvDb.collection("tv_bridges").doc(validToken).update({
      uid: BOB_UID,
      updatedAt: new Date(Date.now() - 200),
    })
  );
  await assertFails(tvDb.collection("tv_bridges").doc(validToken).delete());
  await assertFails(bobDb.collection("tv_bridges").doc(validToken).delete());

  // Owner can delete/revoke bridge
  await assertSucceeds(aliceDb.collection("tv_bridges").doc(validToken).delete());
});

test("TV pairing approval accepts numeric 6-digit code with syncId and full payload", async () => {
  const code = "849-210";
  const tvDb = testEnv.unauthenticatedContext().firestore();
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const tvRef = tvDb.collection("tv_pairing").doc(code);
  const aliceRef = aliceDb.collection("tv_pairing").doc(code);

  await assertSucceeds(tvRef.set(validPendingPairingPayload()));
  await assertSucceeds(
    aliceRef.update({
      status: "approved",
      uid: ALICE_UID,
      email: "alice@example.com",
      syncId: "vault_0123456789abcdefghijklmnopqrstuvwxyzABC",
      syncToken: "bridge_0123456789abcdefghijklmnopqrstuvwxyzABC",
      payload: {
        languageCode: "pt-BR",
        useCorsProxy: false,
        corsProxyPrefix: "https://corsproxy.io/?url=",
        activeProfileId: "profile_main",
        addons: [],
        profiles: [{ id: "profile_main", name: "Principal", avatarId: "movie" }],
        favorites: [{ mediaId: "tt1375666", type: "movie", name: "Inception" }],
        continueWatching: [],
        themeColors: { darkMode: true, accentColorArgb: 0xFFE50914, backgroundColorArgb: 0xFF0A0A0E },
        settings: { interfaceMode: "AUTO", tvUiZoom: "ZOOM_80" },
        clientUpdatedAtMs: Date.now() - 1000,
        clientOriginId: "phone_01",
      },
      approvedAt: new Date(Date.now() - 500),
    })
  );
  const snap = await assertSucceeds(tvRef.get());
  if (!snap.exists || snap.data().syncId !== "vault_0123456789abcdefghijklmnopqrstuvwxyzABC") {
    throw new Error("Expected syncId and payload on approved tv_pairing doc");
  }
  await assertSucceeds(tvRef.delete());
});

test("SyncVault: authenticated owner creates, list denied, paired TV reads/updates, ownerUid immutable, owner deletes", async () => {
  const validSyncId = "vault_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-";
  const now = new Date(Date.now() - 2000);
  const baseVault = {
    ownerUid: ALICE_UID,
    active: true,
    languageCode: "pt-BR",
    useCorsProxy: false,
    corsProxyPrefix: "https://corsproxy.io/?url=",
    activeProfileId: "profile_main",
    addons: [],
    profiles: [{ id: "profile_main", name: "Principal", avatarId: "movie" }],
    favorites: [],
    continueWatching: [],
    themeColors: { darkMode: true, accentColorArgb: 0xFFE50914, backgroundColorArgb: 0xFF0A0A0E },
    settings: { interfaceMode: "AUTO", tvUiZoom: "ZOOM_80" },
    clientUpdatedAtMs: Date.now() - 1000,
    clientOriginId: "phone_1",
    createdAt: now,
    updatedAt: now,
  };

  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const bobDb = testEnv.authenticatedContext(BOB_UID).firestore();
  const tvDb = testEnv.unauthenticatedContext().firestore();

  // Enumeration strictly denied
  await assertFails(tvDb.collection("sync_vault").get());
  await assertFails(aliceDb.collection("sync_vault").get());

  // Short syncId rejected & owner spoofing rejected
  await assertFails(aliceDb.collection("sync_vault").doc("short").set(baseVault));
  await assertFails(tvDb.collection("sync_vault").doc(validSyncId).set(baseVault));
  await assertFails(aliceDb.collection("sync_vault").doc(validSyncId).set({ ...baseVault, ownerUid: BOB_UID }));

  // Owner creates vault
  await assertSucceeds(aliceDb.collection("sync_vault").doc(validSyncId).set(baseVault));

  // Paired TV with exact high-entropy syncId can read & push updates
  await assertSucceeds(tvDb.collection("sync_vault").doc(validSyncId).get());
  await assertSucceeds(
    tvDb.collection("sync_vault").doc(validSyncId).update({
      favorites: [{ mediaId: "tt1375666", type: "movie", name: "Inception" }],
      clientOriginId: "tv_1",
      clientUpdatedAtMs: Date.now() - 500,
      updatedAt: new Date(Date.now() - 500),
    })
  );

  // Paired TV / Bob cannot mutate ownerUid or delete vault
  await assertFails(
    tvDb.collection("sync_vault").doc(validSyncId).update({
      ownerUid: BOB_UID,
      updatedAt: new Date(Date.now() - 200),
    })
  );
  await assertFails(tvDb.collection("sync_vault").doc(validSyncId).delete());
  await assertFails(bobDb.collection("sync_vault").doc(validSyncId).delete());

  // Owner can delete vault
  await assertSucceeds(aliceDb.collection("sync_vault").doc(validSyncId).delete());
});

test("TV presence & cast: list denied, valid syncId or owner UID allowed, invalid action/fields rejected", async () => {
  const validSyncId = "cast_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-";
  const tvDb = testEnv.unauthenticatedContext().firestore();
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const bobDb = testEnv.authenticatedContext(BOB_UID).firestore();

  // Enumeration strictly denied
  await assertFails(tvDb.collection("tv_presence").get());
  await assertFails(aliceDb.collection("tv_presence").get());
  await assertFails(tvDb.collection("tv_cast").get());
  await assertFails(aliceDb.collection("tv_cast").get());

  // Short unauth key rejected
  await assertFails(
    tvDb.collection("tv_presence").doc("short").set({
      online: true,
      deviceName: "CineStream TV",
      lastSeen: Date.now(),
    })
  );

  // TV posts presence heartbeat with shared high-entropy syncId
  await assertSucceeds(
    tvDb.collection("tv_presence").doc(validSyncId).set({
      online: true,
      deviceName: "CineStream TV",
      lastSeen: Date.now(),
      originId: "tv_01",
    })
  );
  await assertSucceeds(aliceDb.collection("tv_presence").doc(validSyncId).get());

  // Extra field rejected on presence
  await assertFails(
    tvDb.collection("tv_presence").doc(validSyncId).set({
      online: true,
      deviceName: "CineStream TV",
      lastSeen: Date.now(),
      evil: true,
    })
  );

  // Signed-in owner can use own UID directly for presence & cast, Bob cannot access Alice's UID doc
  await assertSucceeds(
    aliceDb.collection("tv_presence").doc(ALICE_UID).set({
      online: true,
      deviceName: "CineStream TV",
      lastSeen: Date.now(),
    })
  );
  await assertFails(bobDb.collection("tv_presence").doc(ALICE_UID).get());
  await assertFails(bobDb.collection("tv_cast").doc(ALICE_UID).set({ action: "STOP", timestamp: Date.now() }));

  // Valid PLAY cast command with full metadata
  await assertSucceeds(
    aliceDb.collection("tv_cast").doc(validSyncId).set({
      action: "PLAY",
      title: "Inception",
      imdbId: "tt1375666",
      type: "movie",
      season: null,
      episode: null,
      streamUrl: "https://example.com/stream.m3u8",
      infoHash: null,
      currentTime: 142.5,
      subtitleUrl: "https://example.com/pt.srt",
      timestamp: Date.now(),
      senderOriginId: "phone_01",
    })
  );
  await assertSucceeds(tvDb.collection("tv_cast").doc(validSyncId).get());

  // Valid remote commands (PAUSE, SEEK, STOP)
  await assertSucceeds(
    aliceDb.collection("tv_cast").doc(validSyncId).set({
      action: "SEEK",
      currentTime: 152.5,
      seekDelta: 10,
      timestamp: Date.now(),
    })
  );
  await assertSucceeds(
    aliceDb.collection("tv_cast").doc(validSyncId).set({
      action: "PAUSE",
      timestamp: Date.now(),
    })
  );
  await assertSucceeds(
    aliceDb.collection("tv_cast").doc(validSyncId).set({
      action: "STOP",
      timestamp: Date.now(),
    })
  );

  // Invalid action rejected
  await assertFails(
    aliceDb.collection("tv_cast").doc(validSyncId).set({
      action: "EXEC_SHELL",
      timestamp: Date.now(),
    })
  );
});



