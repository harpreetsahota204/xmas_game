import { readFileSync } from 'node:fs';
import type * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { buildLandmarks, landmarkPlacements, landmarkSuppressedBuildings, projectLatLon } from './Landmarks';
import type { GameMap } from './MapData';
import { pointInPolygon } from './MapSpatial';

const map = JSON.parse(readFileSync('public/data/map.json', 'utf8')) as GameMap;

describe('Landmarks placement', () => {
  it('projects like the offline map pipeline (origin → 0, north → -z, east → +x)', () => {
    const [x0, z0] = projectLatLon(map.meta, map.meta.originLat, map.meta.originLon);
    expect(Math.abs(x0)).toBeLessThan(1e-9);
    expect(Math.abs(z0)).toBeLessThan(1e-9);
    const [, zn] = projectLatLon(map.meta, map.meta.originLat + 0.001, map.meta.originLon);
    const [xe] = projectLatLon(map.meta, map.meta.originLat, map.meta.originLon + 0.001);
    expect(zn).toBeCloseTo(-110.54, 2);
    expect(xe).toBeGreaterThan(70);
  });

  it('places every landmark inside the map on its own OSM footprint', () => {
    const placements = landmarkPlacements(map);
    expect(placements).toHaveLength(15);
    for (const placement of placements) {
      expect(placement.insideBounds, placement.id).toBe(true);
      // Each replaces at least one generic extrusion whose footprint holds the origin
      // (the bridge's claim is its pod, offset from the mid-span origin).
      expect(placement.suppressed.length, placement.id).toBeGreaterThan(0);
      if (placement.id !== 'esplanade-riel' && placement.id !== 'bank-of-montreal') {
        const holds = placement.suppressed.some((i) => pointInPolygon(placement.x, placement.z, map.buildings[i].footprint));
        expect(holds, placement.id).toBe(true);
      }
    }
  });

  it('suppresses exactly the landmark lots (and the small canopies on the station front)', () => {
    const suppressed = landmarkSuppressedBuildings(map);
    const byId = Object.fromEntries(landmarkPlacements(map).map((p) => [p.id, p.suppressed.map((i) => map.buildings[i])]));
    // One big building per landmark, of the right size class.
    expect(byId['richardson-building'].map((b) => b.height)).toEqual([60]);
    expect(byId['ashdown-warehouse'].map((b) => b.height)).toEqual([26]);
    expect(byId['union-bank-tower'].map((b) => b.height)).toEqual([42]); // not the annex
    expect(byId['pantages-playhouse']).toHaveLength(1);
    expect(byId['bank-of-montreal']).toHaveLength(1);
    expect(byId.cmhr).toHaveLength(1);
    expect(byId['esplanade-riel']).toHaveLength(1);
    expect(byId['union-station'].some((b) => b.type === 'train_station')).toBe(true);
    // Downtown, Broadway and The Forks: each replaces exactly its own OSM lot.
    expect(byId['electric-railway-chambers'].map((b) => b.height)).toEqual([44.8]);
    expect(byId['confederation-building'].map((b) => b.height)).toEqual([43]);
    expect(byId['hotel-fort-garry'].map((b) => b.height)).toEqual([47]);
    expect(byId['manitoba-legislature'].map((b) => b.type)).toEqual(['public']);
    expect(byId['johnston-terminal'].map((b) => b.type)).toEqual(['industrial']);
    expect(byId['st-boniface-cathedral'].map((b) => b.type)).toEqual(['cathedral']);
    // The market plus its lookout tower (18.3 m), glass pavilion and The Canopy.
    expect(byId['forks-market'].map((b) => b.height).sort((a, b) => a - b)).toEqual([6, 8, 11, 18.3]);
    expect(suppressed.size).toBeLessThanOrEqual(21);
  });
});

describe('Landmarks build', () => {
  it('stays inside the triangle and draw-call budget, desktop and mobile', () => {
    for (const viewScale of [1, 0.55]) {
      const landmarks = buildLandmarks(map, { viewScale });
      expect(landmarks.stats.triangles).toBeLessThanOrEqual(75000);
      // 15 landmark meshes + cables + bulbs (signs need a DOM canvas, absent here).
      expect(landmarks.stats.drawCalls).toBeLessThanOrEqual(25);
      expect(landmarks.group.children.length).toBe(landmarks.stats.drawCalls);
      for (const c of landmarks.colliders) {
        expect(Number.isFinite(c.x) && Number.isFinite(c.z) && Number.isFinite(c.yaw)).toBe(true);
        expect(c.halfX).toBeGreaterThan(0);
        expect(c.height).toBeGreaterThan(0);
      }
      landmarks.dispose();
    }
  });

  it('gives every landmark solid colliders on its own lot', () => {
    const landmarks = buildLandmarks(map);
    for (const placement of landmarks.placements) {
      const near = landmarks.colliders.filter((c) => Math.hypot(c.x - placement.x, c.z - placement.z) < 70);
      expect(near.length, placement.id).toBeGreaterThan(0);
    }
    landmarks.dispose();
  });

  it('tops the Legislative Building with the Golden Boy (~74 m) and the Fort Garry with its roof sign', () => {
    const landmarks = buildLandmarks(map);
    const top = (id: string): number => {
      const mesh = landmarks.group.getObjectByName(`Landmark(${id})`) as THREE.Mesh;
      return mesh.geometry.boundingBox?.max.y ?? 0;
    };
    expect(top('manitoba-legislature')).toBeGreaterThan(70);
    expect(top('manitoba-legislature')).toBeLessThan(80);
    expect(top('hotel-fort-garry')).toBeGreaterThan(50);
    expect(top('electric-railway-chambers')).toBeCloseTo(46.1, 0);
    landmarks.dispose();
  });

  it('is deterministic', () => {
    const a = buildLandmarks(map);
    const b = buildLandmarks(map);
    expect(a.stats).toEqual(b.stats);
    expect(a.colliders).toEqual(b.colliders);
    a.dispose();
    b.dispose();
  });
});
