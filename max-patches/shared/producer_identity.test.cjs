const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(
  require.resolve("./producer_identity.js"),
  "utf8"
);

function fixture(watch = true) {
  const output = [];
  const tasks = [];
  const posts = [];
  let deviceAvailable = true;
  let handles = 0;
  let timers = 0;
  let track = 0;
  let invalidNameQueries = 0;
  const context = {
    Array,
    Number,
    String,
    JSON,
    isFinite,
    jsarguments: watch ? ["producer_identity.js", "watch"] : [],
    LiveAPI: function LiveAPI(apiPath) {
      handles++;
      return {
        goto(path) {
          apiPath = path;
        },
        get device() {
          return apiPath === "live_set this_device";
        },
        get id() {
          return this.device ? (deviceAvailable ? 29 : 0) : 17 + track;
        },
        get type() {
          return this.device ? "MaxDevice" : "Track";
        },
        get unquotedpath() {
          return `live_set tracks ${track}` + (this.device ? " devices 1" : "");
        },
        get(property) {
          assert.equal(property, "name");
          if (!this.id) {
            invalidNameQueries++;
            throw new Error("get: no valid object set");
          }
          return this.device ? "Owned listener" : "Owned track";
        }
      };
    },
    Task: function Task(callback, target, ...args) {
      timers++;
      const task = {
        cancelled: false,
        cancel() {
          task.cancelled = true;
        },
        schedule(delay) {
          task.delay = delay;
          tasks.push(task);
        },
        run() {
          if (!task.cancelled) callback.apply(target, args);
        }
      };
      return task;
    },
    outlet: (...atoms) => output.push(atoms),
    post: (...atoms) => posts.push(atoms)
  };
  vm.runInNewContext(source, context);
  return {
    output,
    tasks,
    posts,
    allocations: () => ({ handles, timers }),
    move: (index) => {
      track = index;
    },
    start: () => context.bang(),
    delete: () => context.notifydeleted(),
    setAvailable: (value) => {
      deviceAvailable = value;
    },
    invalidQueries: () => invalidNameQueries,
    refresh() {
      const task = tasks.shift();
      assert.ok(task);
      task.run();
    }
  };
}

test("a long-running watch reuses its handles and timer and resolves the new parent after a move", () => {
  const f = fixture();
  f.start();
  const initial = f.allocations();
  for (let i = 0; i < 7200; i++) f.refresh();
  assert.equal(f.output.length, 1);
  f.move(2);
  f.refresh();
  assert.equal(JSON.parse(f.output.at(-1)[2]).track.id, "19");
  assert.deepEqual(f.allocations(), initial);
});

test("watch reports unavailable placement without querying an invalid Live object and recovers the actual identity", () => {
  const f = fixture();
  f.start();
  const identity = JSON.parse(f.output[0][2]);
  assert.equal(identity.canonicalPath, "live_set tracks 0 devices 1");
  f.setAvailable(false);
  f.refresh();
  assert.deepEqual(f.output.at(-1), [0, "identity-unavailable"]);
  assert.equal(f.invalidQueries(), 0);
  const unavailableCount = f.output.length;
  f.refresh();
  assert.equal(f.output.length, unavailableCount);
  f.setAvailable(true);
  f.refresh();
  assert.deepEqual(JSON.parse(f.output.at(-1)[2]), identity);
  assert.equal(f.invalidQueries(), 0);
});

test("cold watch waits for a valid object without issuing name queries against id zero", () => {
  const f = fixture();
  f.setAvailable(false);
  f.start();
  assert.deepEqual(f.output, [[0, "identity-unavailable"]]);
  assert.equal(f.invalidQueries(), 0);
  assert.equal(f.tasks[0].delay, 500);
  f.setAvailable(true);
  f.refresh();
  assert.equal(f.output.at(-1)[1], "identity");
});

test("bounded cold retries never query an invalid object and stop after the declared retry limit", () => {
  const f = fixture(false);
  f.setAvailable(false);
  f.start();
  while (f.tasks.length) {
    assert.equal(f.tasks[0].delay, 250);
    f.refresh();
  }
  assert.equal(f.output.length, 0);
  assert.equal(f.invalidQueries(), 0);
  assert.equal(f.posts.length, 1);
  assert.match(f.posts[0][0], /identity unavailable after 20 retries/);
});

test("deleting a watched producer cancels its scheduled placement refresh", () => {
  const f = fixture();
  f.start();
  f.delete();
  f.setAvailable(false);
  f.refresh();
  assert.equal(f.output.length, 1);
  assert.equal(f.tasks.length, 0);
  assert.equal(f.invalidQueries(), 0);
});
