// server.js
const express = require('express');
const cors = require('cors');
const admin = require('firebase-admin');
const axios = require('axios');

// Initialize Express
const app = express();
app.use(cors());
app.use(express.json());

// Initialize Firestore
admin.initializeApp({
  credential: admin.credential.applicationDefault()
});
const db = admin.firestore();

// Constants
const OPEN_METEO_API = 'https://api.open-meteo.com/v1/forecast';
const NORDPOOL_API = 'https://www.nordpoolgroup.com/api/marketdata/page/10';
const FINGRID_API = 'https://data.fingrid.fi/api/datasets';

// Thermal model constants (simplified)
const THERMAL_CONSTANTS = {
  HIGH_INSULATION: { uValue: 0.15, heatCapacity: 250 }, // kWh/°C
  MEDIUM_INSULATION: { uValue: 0.25, heatCapacity: 200 },
  LOW_INSULATION: { uValue: 0.40, heatCapacity: 150 }
};

// Helper: Fetch weather data from Open-Meteo
async function fetchWeatherData(lat, lon) {
  try {
    const response = await axios.get(OPEN_METEO_API, {
      params: {
        latitude: lat,
        longitude: lon,
        hourly: 'temperature_2m,windspeed_10m,shortwave_radiation',
        timezone: 'Europe/Helsinki',
        forecast_days: 2
      }
    });
    return response.data.hourly;
  } catch (error) {
    console.error('Weather API error:', error.message);
    throw new Error('Failed to fetch weather data');
  }
}

// Helper: Fetch electricity spot prices (Nord Pool - Finland FI area)
async function fetchSpotPrices() {
  try {
    // Note: This is a simplified example. Real implementation needs proper Nord Pool API access
    // For demo purposes, generating realistic price pattern
    const basePrice = 50; // €/MWh
    const prices = [];
    const now = new Date();
    
    for (let i = 0; i < 24; i++) {
      const hour = new Date(now);
      hour.setHours(now.getHours() + i, 0, 0, 0);
      
      // Price pattern: low at night (2-5 AM), peaks at 8 AM and 5 PM
      let multiplier = 1.0;
      const hourOfDay = hour.getHours();
      
      if (hourOfDay >= 2 && hourOfDay <= 5) {
        multiplier = 0.6; // Night valley
      } else if (hourOfDay === 8 || hourOfDay === 17) {
        multiplier = 1.8; // Morning/evening peaks
      } else if (hourOfDay >= 9 && hourOfDay <= 16) {
        multiplier = 1.3; // Daytime
      }
      
      prices.push({
        timestamp: hour.toISOString(),
        price: (basePrice * multiplier * (0.9 + Math.random() * 0.2)).toFixed(2), // €/MWh
        hour: hourOfDay
      });
    }
    
    return prices;
  } catch (error) {
    console.error('Price API error:', error.message);
    throw new Error('Failed to fetch spot prices');
  }
}

// Helper: Fetch grid data from Fingrid
async function fetchGridData() {
  try {
    // Simplified grid data - real implementation would use Fingrid API
    return {
      windPowerShare: 25 + Math.random() * 30, // 25-55%
      gridLoad: 8000 + Math.random() * 2000, // MW
      carbonIntensity: 80 + Math.random() * 40, // gCO2/kWh
      timestamp: new Date().toISOString()
    };
  } catch (error) {
    console.error('Grid API error:', error.message);
    throw new Error('Failed to fetch grid data');
  }
}

// Optimization Algorithm
function calculateOptimalStrategy(weather, prices, insulation) {
  const thermal = THERMAL_CONSTANTS[insulation.toUpperCase() + '_INSULATION'];
  const strategy = [];
  
  // Find price valleys (cheapest 6 hours)
  const sortedPrices = [...prices].sort((a, b) => parseFloat(a.price) - parseFloat(b.price));
  const cheapestHours = new Set(sortedPrices.slice(0, 6).map(p => p.hour));
  
  for (let i = 0; i < 24; i++) {
    const temp = weather.temperature_2m[i];
    const price = parseFloat(prices[i].price);
    const avgPrice = prices.reduce((sum, p) => sum + parseFloat(p.price), 0) / prices.length;
    
    let mode = 'NORMAL';
    let targetDelta = 0;
    
    // Critical cold - always heat
    if (temp < -15) {
      mode = 'BOOST';
      targetDelta = 1.5;
    }
    // Cheap electricity + upcoming cold - pre-charge
    else if (cheapestHours.has(i) && i < 23 && weather.temperature_2m[i + 1] < temp - 3) {
      mode = 'BOOST';
      targetDelta = 2.0;
    }
    // Cheap hours - maintain comfort
    else if (price < avgPrice * 0.8) {
      mode = 'NORMAL';
      targetDelta = 0;
    }
    // Expensive hours - eco mode
    else if (price > avgPrice * 1.3) {
      mode = 'ECO';
      targetDelta = -1.0;
    }
    
    strategy.push({
      hour: i,
      mode,
      targetDelta,
      temperature: temp,
      price: prices[i].price,
      solarRadiation: weather.shortwave_radiation[i] || 0
    });
  }
  
  return strategy;
}

// Calculate comfort risk score
function calculateComfortRisk(currentTemp, targetTemp, outdoorTemp, insulation, hoursOff) {
  const thermal = THERMAL_CONSTANTS[insulation.toUpperCase() + '_INSULATION'];
  
  // Heat loss calculation: Q = U * A * ΔT
  // Simplified: assume typical Finnish house 150m² surface area
  const surfaceArea = 150;
  const tempDiff = currentTemp - outdoorTemp;
  const heatLossRate = thermal.uValue * surfaceArea * tempDiff; // kW
  
  // Temperature drop over time
  const tempDrop = (heatLossRate * hoursOff) / thermal.heatCapacity;
  const predictedTemp = currentTemp - tempDrop;
  
  // Comfort score (100 = perfect, 0 = critical)
  let score = 100;
  
  if (predictedTemp < targetTemp - 2) {
    score = Math.max(0, 100 - (targetTemp - predictedTemp) * 20);
  } else if (predictedTemp < targetTemp) {
    score = 100 - (targetTemp - predictedTemp) * 10;
  }
  
  // Freeze risk (pipes at risk below 5°C)
  const freezeRisk = predictedTemp < 10 ? 'HIGH' : predictedTemp < 15 ? 'MEDIUM' : 'LOW';
  
  return {
    score: Math.round(score),
    predictedTemp: predictedTemp.toFixed(1),
    tempDrop: tempDrop.toFixed(1),
    heatLossRate: heatLossRate.toFixed(2),
    freezeRisk,
    recommendation: score < 70 ? 'Override ECO mode - activate heating' : 'Safe to continue'
  };
}

// API Routes

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'healthy', service: 'ATS-Optimizer', version: '1.0.0' });
});

// Endpoint A: Daily optimization strategy
app.get('/strategy/daily-plan', async (req, res) => {
  try {
    const { location_lat, location_lon, insulation_level = 'MEDIUM', user_id } = req.query;
    
    if (!location_lat || !location_lon) {
      return res.status(400).json({ error: 'Missing required parameters: location_lat, location_lon' });
    }
    
    // Fetch all data in parallel
    const [weather, prices, grid] = await Promise.all([
      fetchWeatherData(parseFloat(location_lat), parseFloat(location_lon)),
      fetchSpotPrices(),
      fetchGridData()
    ]);
    
    // Calculate optimal strategy
    const strategy = calculateOptimalStrategy(weather, prices, insulation_level);
    
    // Calculate estimated savings
    const normalCost = prices.reduce((sum, p) => sum + parseFloat(p.price), 0);
    const optimizedCost = strategy.reduce((sum, s) => {
      const multiplier = s.mode === 'BOOST' ? 1.2 : s.mode === 'ECO' ? 0.5 : 1.0;
      return sum + parseFloat(s.price) * multiplier;
    }, 0);
    const savings = ((normalCost - optimizedCost) / normalCost * 100).toFixed(1);
    
    const result = {
      timestamp: new Date().toISOString(),
      location: { lat: location_lat, lon: location_lon },
      insulation: insulation_level,
      strategy,
      summary: {
        estimatedSavings: `${savings}%`,
        avgTemperature: (weather.temperature_2m.slice(0, 24).reduce((a, b) => a + b, 0) / 24).toFixed(1),
        avgPrice: (normalCost / 24).toFixed(2),
        gridCarbonIntensity: grid.carbonIntensity.toFixed(0),
        windPowerShare: grid.windPowerShare.toFixed(1)
      }
    };
    
    // Store in Firestore
    if (user_id) {
      await db.collection('strategies').add({
        userId: user_id,
        ...result,
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });
    }
    
    res.json(result);
  } catch (error) {
    console.error('Strategy endpoint error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Endpoint B: Comfort risk analysis
app.get('/analytics/comfort-risk', async (req, res) => {
  try {
    const {
      current_temp = 21,
      target_temp = 21,
      outdoor_temp,
      insulation_level = 'MEDIUM',
      hours_off = 4,
      location_lat,
      location_lon
    } = req.query;
    
    let outdoorTempValue = parseFloat(outdoor_temp);
    
    // If outdoor temp not provided, fetch from weather API
    if (!outdoorTempValue && location_lat && location_lon) {
      const weather = await fetchWeatherData(parseFloat(location_lat), parseFloat(location_lon));
      outdoorTempValue = weather.temperature_2m[0];
    }
    
    if (!outdoorTempValue) {
      return res.status(400).json({ error: 'Missing outdoor_temp or location coordinates' });
    }
    
    const risk = calculateComfortRisk(
      parseFloat(current_temp),
      parseFloat(target_temp),
      outdoorTempValue,
      insulation_level,
      parseFloat(hours_off)
    );
    
    res.json({
      timestamp: new Date().toISOString(),
      input: {
        currentTemp: current_temp,
        targetTemp: target_temp,
        outdoorTemp: outdoorTempValue.toFixed(1),
        insulation: insulation_level,
        hoursOff: hours_off
      },
      analysis: risk
    });
  } catch (error) {
    console.error('Comfort risk endpoint error:', error);
    res.status(500).json({ error: error.message });
  }
});

// User profile management
app.post('/user/profile', async (req, res) => {
  try {
    const { user_id, location, insulation_level, target_temp, heat_pump_type } = req.body;
    
    if (!user_id) {
      return res.status(400).json({ error: 'user_id is required' });
    }
    
    const profile = {
      userId: user_id,
      location,
      insulationLevel: insulation_level || 'MEDIUM',
      targetTemp: target_temp || 21,
      heatPumpType: heat_pump_type || 'GSHP',
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    };
    
    await db.collection('users').doc(user_id).set(profile, { merge: true });
    
    res.json({ success: true, profile });
  } catch (error) {
    console.error('Profile endpoint error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get historical strategies
app.get('/user/history', async (req, res) => {
  try {
    const { user_id, limit = 10 } = req.query;
    
    if (!user_id) {
      return res.status(400).json({ error: 'user_id is required' });
    }
    
    const snapshot = await db.collection('strategies')
      .where('userId', '==', user_id)
      .orderBy('createdAt', 'desc')
      .limit(parseInt(limit))
      .get();
    
    const history = [];
    snapshot.forEach(doc => {
      history.push({ id: doc.id, ...doc.data() });
    });
    
    res.json({ history });
  } catch (error) {
    console.error('History endpoint error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Start server
const PORT = process.env.PORT || 8080;
app.listen(PORT, () => {
  console.log(`ATS-Optimizer Backend running on port ${PORT}`);
  console.log(`Environment: ${process.env.NODE_ENV || 'development'}`);
});