/* global autowatch: writable, outlets: writable, LiveAPI, outlet, post */
/* eslint no-unused-vars: off */
autowatch = 1;
outlets = 4;
var ready = false;
var candidate = null;
var requested = 0;
var wanted = null;
var actual = null;
var ownerPattern = /^(live_set (?:tracks \d+|return_tracks \d+|master_track)) devices (\d+)$/;
var targetPattern = /^(.*) devices (\d+) parameters (\d+)$/;

function control(name) {
  return this.patcher.getnamed(name);
}
function clockmode(sync) {
  control("free").hidden = Number(sync) !== 0;
  control("beats").hidden = Number(sync) === 0;
}
function setValue(name, value) {
  var box = control(name);
  if (Number(box.getvalueof()) !== value) box.message(value);
}
function owner() {
  var self = new LiveAPI("this_device");
  var match = ownerPattern.exec(self.unquotedpath);
  if (!match) throw new Error("Signature LFO must be on a top-level track");
  return { path: match[1], index: Number(match[2]) };
}
function requestedPath() {
  var track = owner();
  var d = Number(control("destination").getvalueof());
  var p = Number(control("parameter").getvalueof());
  if (d === track.index) throw new Error("Cannot map Signature LFO to itself");
  return track.path + " devices " + d + " parameters " + p;
}
function finish(ok) {
  setValue("ack", ok ? requested : -requested);
  wanted = null;
}
function initialize() {
  ready = true;
  outlet(0, "getid");
}
function poll() {
  if (ready) outlet(0, "getid");
}
function command(token) {
  if (!ready || !token) return;
  requested = Math.round(token);
  wanted = null;
  try {
    var op = requested % 4;
    if (op === 1) {
      candidate = null;
      if (actual !== 0)
        throw new Error("Remote is bound or has not reported its state");
      var path = requestedPath();
      var target = new LiveAPI(path);
      if (
        !Number(target.id) ||
        target.type !== "DeviceParameter" ||
        Number(target.get("is_quantized")) ||
        !Number(target.get("is_enabled"))
      )
        throw new Error("Expected an enabled continuous parameter");
      candidate = { id: Number(target.id), path: path, token: requested };
      finish(true);
    } else if (op === 2) {
      if (
        actual !== 0 ||
        !candidate ||
        candidate.token + 1 !== requested ||
        requestedPath() !== candidate.path ||
        Number(new LiveAPI(candidate.path).id) !== candidate.id
      )
        throw new Error("Target changed since preparation");
      wanted = candidate.id;
      candidate = null;
      scaleTarget(new LiveAPI("id " + wanted));
      outlet(1, "id", wanted);
      poll();
    } else if (op === 3) {
      candidate = null;
      wanted = 0;
      outlet(1, "id", 0);
      poll();
    }
  } catch (error) {
    candidate = null;
    post("Signature LFO: " + error + "\n");
    finish(false);
  }
}
function scaleTarget(target) {
  outlet(2, Number(target.get("min")));
  outlet(3, Number(target.get("max")));
}
// Max 8's remote~ has no outlet. Its parallel persistent live.object
// identifies the target; Live must also report that the parameter is disabled.
function id(value) {
  var changed = actual !== Number(value);
  actual = Number(value);
  var d = -1,
    p = -1;
  if (Number(value)) {
    var target = new LiveAPI("id " + value);
    if (changed) {
      scaleTarget(target);
      var device = new LiveAPI(target.unquotedpath + " canonical_parent");
      control("targetName").message("set", String(device.get("name")) + " / " + String(target.get("name")));
    }
    var match = targetPattern.exec(target.unquotedpath);
    d = -2; // The binding exists but its owner moved out of this track.
    if (match && match[1] === owner().path) {
      d = Number(match[2]);
      p = Number(match[3]);
    }
  } else if (changed) control("targetName").message("set", "Unmapped");
  setValue("boundDevice", d);
  setValue("boundParameter", p);
  if (wanted !== null && Number(value) === wanted &&
      (!wanted || !Number(target.get("is_enabled")))) finish(true);
}
