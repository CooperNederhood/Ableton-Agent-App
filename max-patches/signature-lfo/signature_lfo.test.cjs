/* global __dirname */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const vm = require("node:vm");

function fixture(remoteResponds = true) {
  const source = "live_set tracks 0 devices 2";
  const target = "live_set tracks 0 devices 1 parameters 1";
  const paths = new Map([
    [source, 11],
    [target, 23],
    ["live_set tracks 0 devices 0 parameters 1", 19],
  ]);
  const values = {
    destination: 1,
    parameter: 1,
    ack: 0,
    boundDevice: -1,
    boundParameter: -1,
  };
  let bound = 0;
  const commands = [];
  const ctx = vm.createContext({
    post() {},
    patcher: {
      getnamed: (key) => ({
        getvalueof: () => values[key],
        message: (n, text) => {
          values[key] = n === "set" ? text : n;
        },
      }),
    },
    LiveAPI: function (path) {
      if (path === "this_device") path = source;
      if (path.startsWith("id "))
        path = [...paths].find(([, id]) => id === Number(path.slice(3)))?.[0];
      this.unquotedpath = path;
      this.id = paths.get(path) || 0;
      this.type = "DeviceParameter";
      this.get = (name) => [
        Number(name === "is_enabled" && (!remoteResponds || bound !== this.id)),
      ];
    },
    outlet(index, selector, id) {
      if (index === 0 && selector === "getid") ctx.id(bound);
      if (index === 1 && selector === "id") {
        commands.push(id);
        bound = id;
      }
    },
  });
  vm.runInContext(
    readFileSync(join(__dirname, "signature_lfo.js"), "utf8"),
    ctx,
  );
  ctx.initialize();
  return { ctx, paths, values, commands, target };
}
test("prepare captures only the chosen sibling; apply and release require remote readback", () => {
  const { ctx, values, commands } = fixture();
  ctx.command(5);
  assert.deepEqual(commands, []);
  ctx.command(6);
  assert.deepEqual(commands, [23]);
  assert.notEqual(values.targetName, "Unmapped");
  assert.deepEqual(
    [values.boundDevice, values.boundParameter, values.ack],
    [1, 1, 6],
  );
  ctx.command(7);
  assert.equal(values.targetName, "Unmapped");
  assert.deepEqual(commands, [23, 0]);
  assert.deepEqual(
    [values.boundDevice, values.boundParameter, values.ack],
    [-1, -1, 7],
  );
});
test("does not bind a replacement that now occupies the prepared path", () => {
  const { ctx, paths, target, values, commands } = fixture();
  ctx.command(5);
  paths.set(target, 26);
  ctx.command(6);
  assert.equal(values.ack, -6);
  assert.deepEqual(commands, []);
});
test("a witness ID alone does not acknowledge a parameter Live still allows editing", () => {
  const { ctx, values } = fixture(false);
  ctx.command(5);
  ctx.command(6);
  ctx.poll();
  assert.equal(values.ack, 5);
});
test("does not replay a saved apply command after reopening", () => {
  const { ctx, commands } = fixture();
  ctx.command(6);
  assert.deepEqual(commands, []);
});
