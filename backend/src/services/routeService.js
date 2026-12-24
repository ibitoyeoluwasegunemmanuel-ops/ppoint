import Landmark from '../models/Landmark.js';
import { calculateRouteConfidence } from '../data/driverIntelligenceStore.js';

const OSRM_PROFILES = {
  driving: 'car',
  'driving-car': 'car',
  car: 'car',
  motorcycle: 'car',
  walking: 'foot',
  foot: 'foot',
  cycling: 'bike',
  bike: 'bike',
  'public-transport': 'car',
  transit: 'car',
};

const calculateDistance = (lat1, lon1, lat2, lon2) => {
  const radius = 6371e3;
  const phi1 = (lat1 * Math.PI) / 180;
  const phi2 = (lat2 * Math.PI) / 180;
  const deltaPhi = ((lat2 - lat1) * Math.PI) / 180;
  const deltaLambda = ((lon2 - lon1) * Math.PI) / 180;
  const a = (Math.sin(deltaPhi / 2) ** 2)
    + (Math.cos(phi1) * Math.cos(phi2) * (Math.sin(deltaLambda / 2) ** 2));
  return radius * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

const formatManeuver = (type, modifier) => {
  const m = modifier ? `${modifier} ` : '';
  switch (type) {
    case 'depart': return 'Head towards destination';
    case 'arrive': return 'You have arrived at your destination';
    case 'turn': return `Turn ${m}`.trim();
    case 'continue': return `Continue ${m}`.trim();
    case 'roundabout': return `At the roundabout, take ${modifier || 'the next exit'}`;
    case 'merge': return `Merge ${m}`.trim();
    case 'on ramp': return `Take the ramp ${m}`.trim();
    case 'off ramp': return `Take the exit ${m}`.trim();
    case 'fork': return `Keep ${modifier || 'straight'} at the fork`;
    case 'end of road': return `Turn ${modifier || 'right'} at the end of the road`;
    case 'use lane': return `Use the ${modifier || 'correct'} lane`;
    case 'rotary': return 'Enter the roundabout';
    default: return type ? `${type} ${m}`.trim() : 'Continue';
  }
};

const syntheticRoute = (lat1, lng1, lat2, lng2, mode) => {
  const earthRadius = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a = (Math.sin(dLat / 2) ** 2) + (Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * (Math.sin(dLng / 2) ** 2));
  const distanceM = earthRadius * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  const speedMs = mode.includes('walk') ? 1.4 : mode.includes('bike') ? 4.5 : 10;
  const durationS = distanceM / speedMs;

  return {
    polyline: [[lat1, lng1], [(lat1 + lat2) / 2, (lng1 + lng2) / 2], [lat2, lng2]],
    distance: Math.round(distanceM),
    duration: Math.round(durationS),
    distance_km: +(distanceM / 1000).toFixed(2),
    duration_minutes: +(durationS / 60).toFixed(1),
    estimated_arrival: new Date(Date.now() + durationS * 1000).toISOString(),
    transport_mode: mode,
    steps: [
      { instruction: 'Head towards destination', distance: distanceM * 0.4, duration: durationS * 0.4, maneuver_type: 'depart' },
      { instruction: 'Continue straight', distance: distanceM * 0.4, duration: durationS * 0.4, maneuver_type: 'continue' },
      { instruction: 'You have arrived at your destination', distance: distanceM * 0.2, duration: durationS * 0.2, maneuver_type: 'arrive' },
    ],
    source: 'estimated',
    warning: 'Routing engine unavailable. Straight-line estimate used.',
  };
};

export const calculateRoute = async ({ startLat, startLng, endLat, endLng, mode = 'driving-car' }) => {
  const normalizedMode = String(mode || 'driving-car').toLowerCase();
  const osrmProfile = OSRM_PROFILES[normalizedMode] || 'car';
  const osrmUrl = `https://router.project-osrm.org/route/v1/${osrmProfile}/${startLng},${startLat};${endLng},${endLat}?overview=full&geometries=geojson&steps=true&annotations=false`;

  try {
    const response = await fetch(osrmUrl, {
      headers: { 'User-Agent': 'PPOINNT-Platform/1.0' },
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      throw new Error(`OSRM returned ${response.status}`);
    }
    const data = await response.json();
    if (data.code !== 'Ok' || !data.routes?.length) {
      throw new Error('No route found by routing engine');
    }

    const route = data.routes[0];
    const coords = route.geometry.coordinates.map(([lng, lat]) => [lat, lng]);
    const distanceM = route.distance;
    const durationS = route.duration;
    const nearbyLandmarks = await Landmark.findNearby(endLat, endLng, 1000);
    const steps = [];

    for (const leg of route.legs || []) {
      for (const step of leg.steps || []) {
        const maneuver = step.maneuver || {};
        const stepLat = maneuver.location ? maneuver.location[1] : null;
        const stepLng = maneuver.location ? maneuver.location[0] : null;
        let instruction = step.name
          ? `${formatManeuver(maneuver.type, maneuver.modifier)} onto ${step.name}`
          : formatManeuver(maneuver.type, maneuver.modifier);

        if (stepLat && stepLng) {
          const closeLandmark = nearbyLandmarks.find((landmark) => (
            calculateDistance(stepLat, stepLng, landmark.latitude, landmark.longitude) < 50
          ));
          if (closeLandmark) {
            instruction += ` (after ${closeLandmark.name})`;
          }
        }

        steps.push({
          instruction,
          maneuver_type: maneuver.type || 'turn',
          maneuver_modifier: maneuver.modifier || null,
          distance: step.distance,
          duration: step.duration,
          name: step.name || null,
          mode: step.mode || osrmProfile,
          location: maneuver.location ? [maneuver.location[1], maneuver.location[0]] : null,
        });
      }
    }

    const confidence = calculateRouteConfidence(startLat, startLng, endLat, endLng, normalizedMode, coords);
    return {
      polyline: coords,
      distance: distanceM,
      duration: durationS,
      distance_km: +(distanceM / 1000).toFixed(2),
      duration_minutes: +(durationS / 60).toFixed(1),
      estimated_arrival: new Date(Date.now() + durationS * 1000).toISOString(),
      transport_mode: normalizedMode,
      steps,
      source: 'osrm',
      confidence,
    };
  } catch {
    const orsKey = process.env.OPENROUTESERVICE_API_KEY;
    if (orsKey) {
      try {
        const orsProfile = normalizedMode.includes('walk') || normalizedMode === 'foot' ? 'foot-walking' : 'driving-car';
        const orsResponse = await fetch(`https://api.openrouteservice.org/v2/directions/${orsProfile}`, {
          method: 'POST',
          headers: {
            Authorization: orsKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ coordinates: [[startLng, startLat], [endLng, endLat]] }),
          signal: AbortSignal.timeout(8000),
        });
        if (!orsResponse.ok) {
          throw new Error(`ORS returned ${orsResponse.status}`);
        }
        const orsData = await orsResponse.json();
        const feature = orsData.features?.[0];
        if (!feature) {
          throw new Error('No route from ORS');
        }

        const coords = feature.geometry.coordinates.map(([lng, lat]) => [lat, lng]);
        const summary = feature.properties.summary;
        const orsSteps = feature.properties.segments?.[0]?.steps?.map((step) => ({
          instruction: step.instruction,
          distance: step.distance,
          duration: step.duration,
          name: step.name || null,
          maneuver_type: 'turn',
          maneuver_modifier: null,
          mode: normalizedMode,
        })) || [];

        return {
          polyline: coords,
          distance: summary.distance,
          duration: summary.duration,
          distance_km: +(summary.distance / 1000).toFixed(2),
          duration_minutes: +(summary.duration / 60).toFixed(1),
          estimated_arrival: new Date(Date.now() + summary.duration * 1000).toISOString(),
          transport_mode: normalizedMode,
          steps: orsSteps,
          source: 'openrouteservice',
        };
      } catch {
        // Fall through to the straight-line estimate.
      }
    }

    return syntheticRoute(startLat, startLng, endLat, endLng, normalizedMode);
  }
};
