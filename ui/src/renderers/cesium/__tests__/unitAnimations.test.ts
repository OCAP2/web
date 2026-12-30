import { describe, it, expect } from "vitest";
import type { Entity3DSnapshot } from "../../map3d.types";
import {
  buildBackblastConeGeometry,
  buildGrenadeOrbGeometry,
  buildMuzzleFlashGeometry,
  UnitAnimationTracker,
} from "../unitAnimations";

function snap(overrides: Partial<Entity3DSnapshot> = {}): Entity3DSnapshot {
  return {
    id: 1,
    x: 100,
    y: 100,
    z: 0,
    direction: 0,
    iconType: "man",
    iconVariant: "west",
    iconSize: [24, 24],
    opacity: 1,
    name: "Unit",
    side: "WEST",
    isPlayer: true,
    isInVehicle: false,
    alive: 1,
    hitActive: false,
    ...overrides,
  };
}

describe("buildMuzzleFlashGeometry", () => {
  it("builds valid 8-triangle outward-normal geometry", () => {
    const geom = buildMuzzleFlashGeometry(0.24, 0.08);
    expect(geom.indices.length).toBe(24);
    expect(geom.positions.length).toBe(24 * 3);
    expect(geom.normals.length).toBe(24 * 3);
    for (let i = 0; i < 24; i++) {
      const len = Math.hypot(
        geom.normals[i * 3],
        geom.normals[i * 3 + 1],
        geom.normals[i * 3 + 2],
      );
      expect(len).toBeCloseTo(1, 3);
    }
    // Zero-size degenerate fallback does not produce NaN normals
    const deg = buildMuzzleFlashGeometry(0, 0);
    expect(deg.normals.every(Number.isFinite)).toBe(true);

    // Backblast cone extends backward along -Z with valid normals (including degenerate 0-size)
    const cone = buildBackblastConeGeometry(1.5, 0.1, 0.35);
    expect(cone.indices.length).toBe(36);
    expect(Math.min(...cone.positions)).toBeLessThanOrEqual(-1.49);
    expect(buildBackblastConeGeometry(0, 0, 0).normals.every(Number.isFinite)).toBe(true);

    // Grenade orb octahedron builds 8 outward triangles (including degenerate 0-size)
    const orb = buildGrenadeOrbGeometry(0.06);
    expect(orb.indices.length).toBe(24);
    expect(buildGrenadeOrbGeometry(0).normals.every(Number.isFinite)).toBe(true);
  });
});

describe("UnitAnimationTracker", () => {
  it("drives soldier walk stride, crouch stride, prone crawl, stance transitions, and shooting recoil", () => {
    const tracker = new UnitAnimationTracker();
    // Initial frame at t=1000ms (dt = 0)
    expect(tracker.beginFrame(1000, true)).toBe(0);
    const idlePose = tracker.update(snap({ id: 1, stance: "STAND", weaponKind: "rifle" }), "manStand", 0, 0);
    expect(idlePose.parts.leftLeg.rx).toBe(0);
    expect(idlePose.muzzleFlash).toBe(0);

    // Advance running north at 4 m/s across several ticks -> legs counter-swing & torso leans forward
    let walkPose = idlePose;
    for (let i = 1; i <= 8; i++) {
      const dt = tracker.beginFrame(1000 + i * 50, true);
      walkPose = tracker.update(
        snap({ id: 1, x: 100, y: 100 + i * 0.2, direction: 0, stance: "STAND", weaponKind: "rifle" }),
        "manStand",
        0,
        dt,
      );
    }
    expect(walkPose.parts.leftLeg.rx).toBeCloseTo(-walkPose.parts.rightLeg.rx, 5);
    expect(Math.abs(walkPose.parts.leftLeg.rx)).toBeGreaterThan(0.05);
    expect(walkPose.parts.torso.rx).toBeGreaterThan(0);
    expect(tracker.hasActiveAnimations()).toBe(true);

    // Stance transition STAND -> CROUCH smoothly lowers phase 1 (holding manStand) then settles into manCrouch
    const dtCrouch = tracker.beginFrame(1450, true);
    const crouchPose1 = tracker.update(
      snap({ id: 1, x: 100, y: 101.8, direction: 0, stance: "CROUCH", weaponKind: "mg" }),
      "manCrouch",
      0,
      dtCrouch,
    );
    expect(crouchPose1.displayModelType).toBe("manStand");
    expect(crouchPose1.body.ty).toBeLessThan(0);
    expect(crouchPose1.body.rx).toBeGreaterThan(0);
    // Advance past midpoint -> swaps cleanly to manCrouch easing down from midpoint height
    let crouchPose = crouchPose1;
    for (let i = 1; i <= 4; i++) {
      const dt = tracker.beginFrame(1450 + i * 80, true);
      crouchPose = tracker.update(
        snap({ id: 1, x: 100, y: 101.8, direction: 0, stance: "CROUCH", weaponKind: "mg" }),
        "manCrouch",
        0,
        dt,
      );
    }
    expect(crouchPose.displayModelType).toBe("manCrouch");
    expect(crouchPose.body.ty).toBeGreaterThan(0);

    // Shoot while crouching -> immediate recoil + muzzle flash
    const dtShot = tracker.beginFrame(1820, true);
    const shotPose = tracker.update(
      snap({ id: 1, x: 100, y: 101.8, direction: 0, stance: "CROUCH", weaponKind: "marksman", firedSeq: 1 }),
      "manCrouch",
      0,
      dtShot,
    );
    expect(shotPose.muzzleFlash).toBeGreaterThan(0);

    // 40ms later: recoil decays and muzzle flash fades
    const dtShot2 = tracker.beginFrame(1860, true);
    const shotDecay = tracker.update(
      snap({ id: 1, x: 100, y: 101.8, direction: 0, stance: "CROUCH", weaponKind: "marksman", firedSeq: 1 }),
      "manCrouch",
      0,
      dtShot2,
    );
    expect(shotDecay.weaponOffset!.tz).toBeLessThan(0);
    expect(shotDecay.weaponOffset!.rx).toBeLessThan(0);

    // Prone crawl animation + rising back up (manProne -> manStand passes through manCrouch!)
    const dtProne = tracker.beginFrame(1920, true);
    const pronePose = tracker.update(
      snap({ id: 1, x: 100, y: 102.0, direction: 0, stance: "PRONE", weaponKind: "pistol", firedSeq: 1 }),
      "manProne",
      0,
      dtProne,
    );
    expect(pronePose.parts.leftLeg).toBeDefined();

    // Unconscious and dead two-phase collapses
    const dtUnc = tracker.beginFrame(1970, true);
    const uncPose1 = tracker.update(snap({ id: 1, x: 100, y: 102.0, alive: 2 }), "manUnconscious", 0, dtUnc);
    expect(uncPose1.active).toBe(true);
    let uncPose2 = uncPose1;
    for (let i = 1; i <= 5; i++) {
      const dt = tracker.beginFrame(1970 + i * 80, true);
      uncPose2 = tracker.update(snap({ id: 1, x: 100, y: 102.0, alive: 2 }), "manUnconscious", 0, dt);
    }
    expect(uncPose2.displayModelType).toBe("manUnconscious");
    // Settled unconscious state returns inactive pose
    const uncSettled = tracker.update(snap({ id: 99, x: 100, y: 102.0, alive: 2 }), "manUnconscious", 0, 0);
    expect(uncSettled.active).toBe(false);
    expect(uncSettled.animKey).toBe("0");

    // 2-step rising transition (manProne -> manStand) smoothly passes through manCrouch at midpoint
    tracker.update(snap({ id: 3, stance: "PRONE" }), "manProne", 0, 0);
    const riseStart = tracker.update(snap({ id: 3, stance: "STAND" }), "manStand", 0, 0.08);
    expect(riseStart.displayModelType).toBe("manProne");
    let riseMid = riseStart;
    for (let i = 0; i < 4; i++) {
      riseMid = tracker.update(snap({ id: 3, stance: "STAND" }), "manStand", 0, 0.1);
    }
    expect(riseMid.displayModelType).toBe("manCrouch");
    let riseEnd = riseMid;
    for (let i = 0; i < 4; i++) {
      riseEnd = tracker.update(snap({ id: 3, stance: "STAND" }), "manStand", 0, 0.1);
    }
    expect(riseEnd.displayModelType).toBe("manStand");

    // Non-soldier modelType switch skips stance height table safely
    tracker.update(snap({ id: 4, iconType: "car" }), "car", 0, 0);
    tracker.update(snap({ id: 4, iconType: "tank" }), "tank", 0, 0.05);

    const dtDead = tracker.beginFrame(2420, true);
    const deadPose = tracker.update(snap({ id: 1, x: 100, y: 102.0, alive: 0 }), "manDead", 0, dtDead);
    expect(deadPose.active).toBe(true);
    // Let dead transition pass midpoint and settle
    for (let i = 1; i <= 12; i++) {
      const dt = tracker.beginFrame(2420 + i * 70, true);
      tracker.update(snap({ id: 1, x: 100, y: 102.0, alive: 0 }), "manDead", 0, dt);
    }
    const settledDead = tracker.update(snap({ id: 1, x: 100, y: 102.0, alive: 0 }), "manDead", 0, 0);
    expect(settledDead.active).toBe(false);
    expect(settledDead.animKey).toBe("0");

    // Teleport reset (> 222 m jump) does not spike velocity
    const dtTele = tracker.beginFrame(3300, true);
    const telePose = tracker.update(
      snap({ id: 2, x: 0, y: 0 }),
      "manStand",
      0,
      dtTele,
    );
    expect(telePose.parts.leftLeg.rx).toBe(0);
    const dtTele2 = tracker.beginFrame(3350, true);
    const telePose2 = tracker.update(
      snap({ id: 2, x: 500, y: 500 }),
      "manStand",
      0,
      dtTele2,
    );
    expect(telePose2.parts.leftLeg.rx).toBe(0);
  });

  it("drives shared grenade throw (frag/smoke) and rocket launcher switch/fire/backblast/stow animations", () => {
    const tracker = new UnitAnimationTracker();
    // 1. Grenade throw across stand, crouch, and prone
    tracker.update(snap({ id: 80, stance: "STAND" }), "manStand", 0, 0);
    const gStart = tracker.update(snap({ id: 80, stance: "STAND", grenadeSeq: 1 }), "manStand", 0, 0.02);
    expect(gStart.active).toBe(true);
    // Wind-up holds grenade orb in hand and raises right arm back
    const gWindup = tracker.update(snap({ id: 80, stance: "STAND", grenadeSeq: 1 }), "manStand", 0, 0.2);
    expect(gWindup.grenadeInHand).toBeDefined();
    expect(gWindup.parts.rightArm.rx).toBeLessThan(-0.5);
    expect(gWindup.parts.torso.ry).toBeLessThan(0);
    // Release whips right arm forward and releases grenade
    const gRelease = tracker.update(snap({ id: 80, stance: "STAND", grenadeSeq: 1 }), "manStand", 0, 0.32);
    expect(gRelease.grenadeInHand).toBeUndefined();
    expect(gRelease.parts.rightArm.rx).toBeGreaterThan(0);
    // Recovery settles back to idle
    let gDone = gRelease;
    for (let i = 0; i < 8; i++) {
      gDone = tracker.update(snap({ id: 80, stance: "STAND", grenadeSeq: 1 }), "manStand", 0, 0.1);
    }
    expect(gDone.active).toBe(false);

    // Crouch and prone grenade orb heights + crawling prone + sequence reset on backward scrub
    tracker.update(snap({ id: 81, stance: "CROUCH", grenadeSeq: 1 }), "manCrouch", 0, 0);
    const gCrouch = tracker.update(snap({ id: 81, stance: "CROUCH", grenadeSeq: 1 }), "manCrouch", 0, 0.2);
    expect(gCrouch.grenadeInHand!.ty).toBeLessThan(gWindup.grenadeInHand!.ty);
    tracker.update(snap({ id: 81, stance: "CROUCH", grenadeSeq: 0 }), "manCrouch", 0, 0.05);

    tracker.update(snap({ id: 82, stance: "PRONE", grenadeSeq: 1, x: 0, y: 0 }), "manProne", 0, 0);
    const gProne = tracker.update(snap({ id: 82, stance: "PRONE", grenadeSeq: 1, x: 0, y: 0.2, vx: 0, vy: 1.5 }), "manProne", 0, 0.2);
    expect(gProne.grenadeInHand!.ty).toBeLessThan(gCrouch.grenadeInHand!.ty);
    // "man" alias normalizes to "manStand" cleanly
    const manAlias = tracker.update(snap({ id: 83, x: 0, y: 0 }), "man", 0, 0);
    expect(manAlias.displayModelType).toBe("manStand");

    // 2. Rocket launcher switch -> shoulder aim -> fire + backblast -> stow back to primary weapon
    tracker.update(snap({ id: 85, stance: "STAND" }), "manStand", 0, 0);
    // Draw phase (0..0.42s): launcherEquip climbs smoothly, primary rifle lowers then hides
    const lDraw1 = tracker.update(snap({ id: 85, stance: "STAND", launcherSeq: 1 }), "manStand", 0, 0.02);
    expect(lDraw1.launcherEquip).toBeGreaterThanOrEqual(0);
    const lDrawMid = tracker.update(snap({ id: 85, stance: "STAND", launcherSeq: 1 }), "manStand", 0, 0.15);
    expect(lDrawMid.launcherEquip).toBeGreaterThan(0);
    expect(lDrawMid.hidePrimaryWeapon).toBe(false);
    // Fully shouldered & firing at t = 0.50s -> primary hidden, muzzle flash + backblast flame & smoke + recoil!
    const lFire = tracker.update(snap({ id: 85, stance: "STAND", launcherSeq: 1 }), "manStand", 0, 0.35);
    expect(lFire.launcherEquip).toBe(1);
    expect(lFire.hidePrimaryWeapon).toBe(true);
    expect(lFire.launcherMuzzleFlash).toBeGreaterThan(0);
    expect(lFire.backblastFlame).toBeGreaterThan(0);
    expect(lFire.backblastSmoke).toBeGreaterThan(0);
    expect(lFire.launcherRecoilZ).toBeLessThan(0);
    // Smoke lingers after flash ends (t ~ 0.80s)
    const lSmoke = tracker.update(snap({ id: 85, stance: "STAND", launcherSeq: 1 }), "manStand", 0, 0.30);
    expect(lSmoke.launcherMuzzleFlash).toBe(0);
    expect(lSmoke.backblastFlame).toBe(0);
    expect(lSmoke.backblastSmoke).toBeGreaterThan(0);
    // Stow phase (t ~ 1.85s): launcher returns toward back
    let lStow = lSmoke;
    for (let i = 0; i < 10; i++) {
      lStow = tracker.update(snap({ id: 85, stance: "STAND", launcherSeq: 1 }), "manStand", 0, 0.1);
    }
    expect(lStow.launcherEquip).toBeGreaterThan(0);
    expect(lStow.launcherEquip).toBeLessThan(1);
    // Complete: back on primary weapon and inactive
    let lDone = lStow;
    for (let i = 0; i < 6; i++) {
      lDone = tracker.update(snap({ id: 85, stance: "STAND", launcherSeq: 1 }), "manStand", 0, 0.1);
    }
    expect(lDone.launcherEquip).toBe(0);
    expect(lDone.hidePrimaryWeapon).toBe(false);
    expect(lDone.active).toBe(false);
    // Backward scrub / reset launcherSeq < lastLauncherSeq does not re-trigger
    const lReset = tracker.update(snap({ id: 85, stance: "STAND", launcherSeq: 0 }), "manStand", 0, 0.05);
    expect(lReset.active).toBe(false);
  });

  it("animates helicopters (rotors, forward tilt, banking) and planes (bank, climb/dive pitch, afterburner)", () => {
    const tracker = new UnitAnimationTracker();
    tracker.beginFrame(1000, true);
    tracker.update(snap({ id: 10, iconType: "heli", x: 0, y: 0, z: 50, direction: 0 }), "heli", 50, 0);

    // Flying forward and turning right
    let heliPose = tracker.update(snap({ id: 10, iconType: "heli", x: 0, y: 0, z: 50, direction: 0 }), "heli", 50, 0);
    for (let i = 1; i <= 6; i++) {
      const dt = tracker.beginFrame(1000 + i * 50, true);
      heliPose = tracker.update(
        snap({ id: 10, iconType: "heli", x: i * 0.4, y: i * 1.5, z: 50, direction: i * 3, firedSeq: i === 6 ? 1 : 0 }),
        "heli",
        50,
        dt,
      );
    }
    expect(heliPose.parts.mainRotor.ry).not.toBe(0);
    expect(heliPose.parts.tailRotor.rx).not.toBe(0);
    expect(heliPose.body.rx).toBeGreaterThan(0); // nose-down forward tilt
    expect(heliPose.body.rz).toBeGreaterThan(0); // banking right
    expect(heliPose.active).toBe(true);

    // Parked empty helicopter on ground ramps rotors down
    const parkedHeli = tracker.update(
      snap({ id: 11, iconType: "heli", x: 10, y: 10, z: 0, crew: { count: 0, names: [] } }),
      "heli",
      0,
      0.05,
    );
    expect(parkedHeli.active).toBe(false);

    // Crewed helicopter idling on ground spins slowly
    const idleHeli = tracker.update(
      snap({ id: 12, iconType: "heli", x: 20, y: 20, z: 0, crew: { count: 2, names: ["Pilot", "Co"] } }),
      "heli",
      0,
      0.05,
    );
    expect(idleHeli.active).toBe(true);

    // Climbing & turning fighter jet
    tracker.update(snap({ id: 20, iconType: "plane", x: 0, y: 0, z: 100, direction: 350 }), "plane", 100, 0);
    let planePose = tracker.update(snap({ id: 20, iconType: "plane", x: 0, y: 0, z: 100, direction: 350 }), "plane", 100, 0);
    for (let i = 1; i <= 5; i++) {
      const dt = tracker.beginFrame(1300 + i * 50, true);
      // Crossing 355 -> 10 deg tests wrapDeltaDeg wrap-around
      planePose = tracker.update(
        snap({ id: 20, iconType: "plane", x: i * 1.2, y: i * 3.5, z: 100 + i * 0.8, direction: (350 + i * 5) % 360 }),
        "plane",
        100 + i * 0.8,
        dt,
      );
    }
    expect(planePose.body.rx).toBeLessThan(0); // climbing nose up
    expect(planePose.body.rz).toBeGreaterThan(0); // banking right
    expect(planePose.parts.afterburner.scale).toBeGreaterThan(0.5);
    expect(planePose.parts.afterburner.scale).toBeLessThanOrEqual(1);
    expect(planePose.parts.afterburner.colorOverride?.[0]).toBe(255);

    // Parked plane hides afterburner, and firing jet shows muzzleFlash in animKey
    const parkedPlane = tracker.update(
      snap({ id: 21, iconType: "plane", x: 0, y: 0, z: 0, engineOn: false }),
      "plane",
      0,
      0,
    );
    expect(parkedPlane.parts.afterburner.scale).toBe(0);

    const dtPlaneShot = tracker.beginFrame(1600, true);
    const firingPlane = tracker.update(
      snap({ id: 20, iconType: "plane", x: 10, y: 30, z: 110, direction: 20, firedSeq: 1 }),
      "plane",
      110,
      dtPlaneShot,
    );
    expect(firingPlane.muzzleFlash).toBeGreaterThan(0);

    // Taxiing plane slowly on runway (not fast, speedMps > 0.5) marks tracker active consistently
    tracker.update(snap({ id: 22, iconType: "plane", x: 0, y: 0, z: 0 }), "plane", 0, 0);
    const dtTaxi = tracker.beginFrame(1650, true);
    const taxiPlane = tracker.update(snap({ id: 22, iconType: "plane", x: 0, y: 0.2, z: 0 }), "plane", 0, dtTaxi);
    expect(taxiPlane.active).toBe(true);
    expect(tracker.hasActiveAnimations()).toBe(true);
  });

  it("animates ground vehicles (wheels, steering, turret slew, barrel recoil), static weapons, ships, and parachutes", () => {
    const tracker = new UnitAnimationTracker();
    tracker.beginFrame(1000, true);

    // Driving car turning left (wrapDeltaDeg negative wrap)
    tracker.update(snap({ id: 30, iconType: "car", x: 0, y: 0, direction: 5 }), "car", 0, 0);
    const dtCar = tracker.beginFrame(1050, true);
    const carPose = tracker.update(snap({ id: 30, iconType: "car", x: -0.2, y: 0.8, direction: 355 }), "car", 0, dtCar);
    expect(carPose.parts.wheelFL.rx).toBeGreaterThan(0);
    expect(carPose.parts.wheelFL.ry).toBeGreaterThan(0); // steered left (+Y)
    expect(carPose.parts.wheelRL.ry).toBe(0);

    // Tank with turret azimuth, elevation, and cannon recoil
    const turretPivot: [number, number, number] = [0, 1.8, 0.2];
    tracker.update(
      snap({ id: 31, iconType: "tank", x: 50, y: 50, direction: 0, turretAzimuth: 90, turretElevation: 10 }),
      "tank",
      0,
      0,
      turretPivot,
    );
    const dtTank = tracker.beginFrame(1100, true);
    const tankPose = tracker.update(
      snap({
        id: 31,
        iconType: "tank",
        x: 50,
        y: 50,
        direction: 0,
        turretAzimuth: 90,
        turretElevation: 10,
        firedSeq: 1,
      }),
      "tank",
      0,
      dtTank,
      turretPivot,
    );
    expect(tankPose.parts.turret.ry).toBeLessThan(0); // 90 deg CW = negative ry
    expect(tankPose.parts.gunBarrel.rx).toBeLessThan(0); // elevated up
    expect(tankPose.barrelParent).toEqual({ pivot: turretPivot, ry: tankPose.parts.turret.ry });
    expect(tankPose.muzzleFlash).toBeGreaterThan(0);

    // APC firing in v1 mode (no turretAzimuth -> falls back to firedBearing)
    const dtApc = tracker.beginFrame(1150, true);
    const apcPose = tracker.update(
      snap({ id: 32, iconType: "apc", x: 60, y: 60, direction: 0, firedSeq: 1, firedBearing: 270 }),
      "apc",
      0,
      dtApc,
    );
    expect(apcPose.parts.turret.ry).toBeGreaterThan(0); // 270 deg = -90 deg CCW = +ry

    // Static weapon & static mortar (both paused and slewing with dt > 0, plus idle)
    const swPose = tracker.update(
      snap({ id: 33, iconType: "staticWeapon", direction: 0, firedSeq: 1, firedBearing: 45 }),
      "staticWeapon",
      0,
      0,
      [0, 1.1, 0],
    );
    expect(swPose.parts.turret.ry).toBeLessThan(0);
    expect(swPose.barrelParent).toBeDefined();

    const swIdle = tracker.update(snap({ id: 35, iconType: "staticWeapon", direction: 0 }), "staticWeapon", 0, 0);
    expect(swIdle.active).toBe(false);

    const mortarPose = tracker.update(
      snap({ id: 34, iconType: "staticMortar", direction: 0, firedSeq: 1, firedBearing: 90 }),
      "staticMortar",
      0,
      0.05,
    );
    expect(mortarPose.parts.gunBarrel.ty).toBeLessThanOrEqual(0);
    // staticMortar applies yaw directly to gunBarrel since it has no turret node
    expect(mortarPose.parts.gunBarrel.ry).toBeLessThan(0);

    // Ship bobbing & spinning propeller (moving, idling with engineOn, and stationary engineOff)
    const dtShip = tracker.beginFrame(1200, true);
    tracker.update(snap({ id: 40, iconType: "ship", x: 0, y: 0, engineOn: true }), "ship", 0, 0);
    const shipPose = tracker.update(snap({ id: 40, iconType: "ship", x: 0, y: 0.5, engineOn: true }), "ship", 0, dtShip);
    expect(shipPose.parts.propeller.rz).not.toBe(0);
    expect(shipPose.active).toBe(true);

    const shipIdleEng = tracker.update(snap({ id: 41, iconType: "ship", x: 0, y: 0, engineOn: true }), "ship", 0, 0.05);
    expect(shipIdleEng.parts.propeller.rz).toBeGreaterThan(0);
    const shipOff = tracker.update(snap({ id: 42, iconType: "ship", x: 0, y: 0, engineOn: false }), "ship", 0, 0.05);
    expect(shipOff.parts.propeller.rz).toBe(0);

    // Parachute airborne sway vs landed still
    const chuteAir = tracker.update(snap({ id: 50, iconType: "parachute", z: 40 }), "parachute", 40, 0.05);
    expect(chuteAir.active).toBe(true);
    expect(chuteAir.parts.canopy.rz).toBeDefined();
    const chuteGround = tracker.update(snap({ id: 51, iconType: "parachute", z: 0 }), "parachute", 0, 0.05);
    expect(chuteGround.active).toBe(false);

    // Unknown type fallback + pause freezes dt=0 + prune & clear
    const unk = tracker.update(snap({ id: 60 }), "unknown", 0, 0);
    expect(unk.active).toBe(false);
    expect(tracker.beginFrame(1300, false)).toBe(0);
    tracker.prune(new Set([10]));
    tracker.clear();
    expect(tracker.hasActiveAnimations()).toBe(false);
  });

  it("uses segment velocities, foreground hitch clamp, infantry hysteresis, heli AGL hysteresis, and zero-slip wheels", () => {
    const tracker = new UnitAnimationTracker();
    // beginFrame clamps foreground hitches (150ms -> 0.1s) and discards >1000ms or negative deltas
    expect(tracker.beginFrame(1000, true)).toBe(0);
    expect(tracker.beginFrame(1150, true)).toBeCloseTo(0.1, 5);
    expect(tracker.beginFrame(3000, true)).toBe(0);
    expect(tracker.beginFrame(2900, true)).toBe(0);

    // Infantry driven by authoritative segment velocity (vx, vy, vz, turnRateDegPerSec)
    tracker.update(snap({ id: 70, x: 0, y: 0, vx: 0, vy: 4, vz: 0, turnRateDegPerSec: 15 }), "manStand", 0, 0);
    let p = tracker.update(
      snap({ id: 70, x: 0, y: 0.2, vx: 0, vy: 4, vz: 0, turnRateDegPerSec: 15 }),
      "manStand",
      0,
      0.05,
    );
    expect(p.active).toBe(true);
    expect(Math.abs(p.parts.leftLeg.rx)).toBeGreaterThan(0);

    // Stopping smoothly decays movingBlend all the way down to 0 (no snap, settles to inactive)
    for (let i = 0; i < 40; i++) {
      p = tracker.update(
        snap({ id: 70, x: 0, y: 0.2, vx: 0, vy: 0, vz: 0, turnRateDegPerSec: 0 }),
        "manStand",
        0,
        0.05,
      );
    }
    expect(p.active).toBe(false);
    expect(p.animKey).toBe("s:manStand:0");

    // Helicopter airborne hysteresis: starts grounded, enters > 1.8m, stays airborne at 1.2m, lands < 1.0m
    tracker.update(snap({ id: 71, iconType: "heli", x: 0, y: 0, z: 0 }), "heli", 0.5, 0);
    const hTakeoff = tracker.update(snap({ id: 71, iconType: "heli", x: 0, y: 1, z: 2, vx: 0, vy: 10 }), "heli", 2.0, 0.1);
    expect(hTakeoff.body.rx).toBeGreaterThan(0);
    const hHover = tracker.update(snap({ id: 71, iconType: "heli", x: 0, y: 2, z: 1.2, vx: 0, vy: 10 }), "heli", 1.2, 0.1);
    expect(hHover.body.rx).toBeGreaterThan(0);
    const hLand = tracker.update(snap({ id: 71, iconType: "heli", x: 0, y: 2, z: 0.5, vx: 0, vy: 0 }), "heli", 0.5, 0.1);
    expect(hLand.body.rx).toBe(0);

    // Ground vehicle wheels stop immediately when displacement stops, and static weapon tracks recorded turretAzimuth
    tracker.update(snap({ id: 72, iconType: "car", x: 0, y: 0, direction: 0 }), "car", 0, 0);
    const carMoved = tracker.update(snap({ id: 72, iconType: "car", x: 0, y: 1, direction: 0 }), "car", 0, 0.1);
    const wheelAfterMove = carMoved.parts.wheelFL.rx;
    const carStopped = tracker.update(snap({ id: 72, iconType: "car", x: 0, y: 1, direction: 0 }), "car", 0, 0.1);
    expect(carStopped.parts.wheelFL.rx).toBe(wheelAfterMove);

    const swRecorded = tracker.update(
      snap({ id: 73, iconType: "staticWeapon", direction: 10, turretAzimuth: 350, turretElevation: 15 }),
      "staticWeapon",
      0,
      0.05,
    );
    expect(swRecorded.parts.turret.ry).toBeGreaterThan(0); // -20 deg rel = +ry
    expect(swRecorded.parts.gunBarrel.rx).toBeLessThan(0);

    // Paused (dt=0) tank & static weapon using firedBearing fallback snap turret immediately
    const pausedTank = tracker.update(
      snap({ id: 74, iconType: "tank", direction: 0, firedSeq: 1, firedBearing: 90 }),
      "tank",
      0,
      0,
    );
    expect(pausedTank.parts.turret.ry).toBeLessThan(0);
    const pausedSw = tracker.update(
      snap({ id: 75, iconType: "staticWeapon", direction: 0, firedSeq: 1, firedBearing: 270 }),
      "staticWeapon",
      0,
      0,
    );
    expect(pausedSw.parts.turret.ry).toBeGreaterThan(0);
  });
});
