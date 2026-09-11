// analytics/staffService.js
//
// Stage 3 (LEADERBOARD_PLAN.md): the main-process half of the staff manager.
//
// THIS IS NOT A SECOND STAFF STORE. Stage 1's storage/sessionStore.js already
// owns `staff.json` (readStaff / readActiveStaff / appendStaff / updateStaff /
// nextStaffId) and remains the only module that touches the file. What lives
// here is the small amount of policy that sits above it:
//
//   - a name is required, trimmed, and length-capped;
//   - a duplicate name (case-insensitively, among ACTIVE staff) is rejected,
//     because a dropdown with two "Sarah"s attributes games to a coin flip;
//   - id allocation and the append are serialized against each other.
//
// That last point is the only subtle one. `nextStaffId()` and `appendStaff()`
// are two separate trips through sessionStore's write queue, so two clients
// adding staff at the same moment could both read "S003" and the second append
// would then throw on the duplicate id. sessionStore.runExclusive() cannot be
// used to bracket them - appendStaff() goes through that same queue internally
// and would deadlock waiting on its own caller. So this module keeps its own
// one-deep promise chain over the compound operation, and retries once on the
// duplicate-id error in case a write arrived from outside it.
//
// Follows the lazy/injectable pattern Stages 1 and 2 use: nothing Electron-
// flavoured is required at load time, and `configure({ store })` lets the test
// suite point the whole thing at a temp folder.

const MAX_STAFF_NAME_LENGTH = 60;

let storeOverride = null;
let logger = console;

/**
 * @param {{store?: object|null, logger?: object|null}} [options]
 */
function configure(options = {}) {
  if ("store" in options) storeOverride = options.store || null;
  if ("logger" in options) logger = options.logger || console;
}

function getStore() {
  if (storeOverride) return storeOverride;
  // Lazy: sessionStore reaches path.js -> Electron `app` only when it must.
  return require("../storage/sessionStore.js");
}

// One in-process chain over "allocate an id then append", so two adds cannot
// both claim the same id. Kept alive across a rejection.
let addChain = Promise.resolve();

function serialize(task) {
  const result = addChain.then(() => task());
  addChain = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

/** @returns {Promise<object[]>} every staff record, active and not. */
function listStaff() {
  return getStore().readStaff();
}

/** @returns {Promise<object[]>} only staff eligible for the Game Master dropdown. */
function listActiveStaff() {
  return getStore().readActiveStaff();
}

function normalizeName(value) {
  return String(value === null || value === undefined ? "" : value)
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Add a staff member. Answers with a result object rather than throwing,
 * because the caller is a modal that has to show the reason on screen.
 *
 * @param {{staffName?: string}|string} input
 * @returns {Promise<{ok: boolean, staff?: object, error?: string}>}
 */
function addStaff(input) {
  const staffName = normalizeName(
    typeof input === "string" ? input : input && input.staffName
  );

  if (!staffName) {
    return Promise.resolve({ ok: false, error: "A staff name is required." });
  }
  if (staffName.length > MAX_STAFF_NAME_LENGTH) {
    return Promise.resolve({
      ok: false,
      error: `A staff name can be at most ${MAX_STAFF_NAME_LENGTH} characters.`,
    });
  }

  return serialize(async () => {
    const store = getStore();

    const existing = await store.readStaff();
    const clash = existing.find(
      (member) =>
        member.active !== false &&
        normalizeName(member.staffName).toLowerCase() === staffName.toLowerCase()
    );
    if (clash) {
      return { ok: false, error: `"${staffName}" is already on the staff list.` };
    }

    // One retry: another process (or a hand-edited file) could have claimed the
    // id between the read and the append.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const staffId = await store.nextStaffId();
      try {
        const staff = await store.appendStaff({ staffId, staffName, active: true });
        return { ok: true, staff };
      } catch (error) {
        if (attempt === 1 || !/already exists/i.test(String(error && error.message))) {
          logger.error?.("[staff] Could not add staff:", error);
          return { ok: false, error: "The staff member could not be saved." };
        }
      }
    }

    return { ok: false, error: "The staff member could not be saved." };
  }).catch((error) => {
    logger.error?.("[staff] Could not add staff:", error);
    return { ok: false, error: "The staff member could not be saved." };
  });
}

/**
 * Activate or deactivate a staff member. Records are NEVER deleted: historic
 * sessions reference them by id and name, so removing one would orphan a
 * permanent record. Deactivating only takes them out of the dropdown.
 *
 * @param {{staffId?: string, active?: boolean}} input
 * @returns {Promise<{ok: boolean, staff?: object, error?: string}>}
 */
async function setStaffActive(input) {
  const staffId = String((input && input.staffId) || "").trim();
  const active = !(input && input.active === false);

  if (!staffId) {
    return { ok: false, error: "A staff member is required." };
  }

  try {
    const staff = await getStore().updateStaff(staffId, { active });
    return { ok: true, staff };
  } catch (error) {
    logger.error?.("[staff] Could not update staff:", error);
    return { ok: false, error: "The staff member could not be updated." };
  }
}

module.exports = {
  MAX_STAFF_NAME_LENGTH,
  configure,
  listStaff,
  listActiveStaff,
  addStaff,
  setStaffActive,
};
