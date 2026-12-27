/// <reference types="@types/google.maps" />
import { useEffect, useRef, useState, useMemo, useCallback } from 'react'
import { AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts'
import { getStationsAPI, getStationAvailabilityAPI, getStationsStatusAPI, getStationPredictionAPI, type StationVO, type ChartData as PredictionChartData, type StationAvailabilityVO } from '@/api/station'
import { planJourneyAPI, type JourneyPlanResponse } from '@/api/journey'
import Weather from '@/components/Weather'
import { parseBackendUtcDateTime, formatChartAxisTime, formatChartTooltipTime } from '@/lib/datetime'
import { filterHistoryByRange, sortHistoryByRequestedAt } from '@/lib/availability-history'
import { createMapCameraIntent } from '@/lib/map-camera-intent'


// ========== Google Maps API Related Constants ==========
/** Global callback name for Google Maps script to call after loading */
const GOOGLE_MAPS_CALLBACK = '__googleMapsCallback'
const DEFAULT_CENTER = '40.12150192260742,-100.45039367675781'
const DEFAULT_ZOOM = 4
const USER_ZOOM = 15
const DEMO_MAP_ID = 'DEMO_MAP_ID'
const MARKER_BASE_Z_INDEX = 1
const MARKER_ACTIVE_Z_INDEX = 10_000

// Helper to safely format update time
const formatUpdateTime = (val: string | number) => {
  if (!val) return '--'

  const num = Number(val)
  // Fix Safari browser not understanding SQL format "YYYY-MM-DD HH:mm:ss", replace space with standard "T"
  const safeString = typeof val === 'string' ? val.replace(' ', 'T') : val

  // If pure number (or numeric string) use num, otherwise use safeString for Date parsing
  const dateObj = !isNaN(num) ? new Date(num) : new Date(safeString)

  // If parsed time is invalid, show --
  if (isNaN(dateObj.getTime())) return '--'

  return dateObj.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })
}

type ChartTimeRange = 'history' | 'future_4h' | 'future_24h'

const chartPrimaryTabClass = (active: boolean) =>
  `flex-1 py-2 text-center text-sm rounded-lg transition-colors duration-150 ${
    active
      ? 'bg-white text-[#007EA7] font-semibold shadow-sm ring-2 ring-white/80'
      : 'text-white/90 hover:bg-white/15'
  }`

const chartSecondaryTabClass = (active: boolean) =>
  `flex-1 py-2 text-center text-xs rounded-md transition-colors duration-150 ${
    active
      ? 'bg-white text-[#007EA7] font-semibold shadow-sm ring-2 ring-white/80'
      : 'text-white/90 hover:bg-white/20'
  }`

const getChartModeLabel = (
  timeRange: ChartTimeRange,
  historyRange: '4h' | '1d'
): string => {
  if (timeRange === 'history') {
    return historyRange === '4h' ? 'Historic · Last 4 Hours' : 'Historic · Last 24 Hours'
  }
  return timeRange === 'future_4h' ? 'Prediction · Next 4 Hours' : 'Prediction · Next 24 Hours'
}

declare global {
  interface Window {
    [GOOGLE_MAPS_CALLBACK]?: () => void
  }
}

function formatLocationError(code: number): string {
  switch (code) {
    case 1:
      return 'Location access denied. Please enable it in your browser settings.'
    case 2:
      return 'Unable to get location information.'
    case 3:
      return 'Location timed out. Please try again.'
    default:
      return 'Location failed. Please try again.'
  }
}

export default function Maps() {
  const mapContainerRef = useRef<HTMLDivElement>(null)

  const [scriptLoaded, setScriptLoaded] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [userPosition, setUserPosition] = useState<{ lat: number; lng: number } | null>(null)
  const [locationLoading, setLocationLoading] = useState(false)
  const [locationError, setLocationError] = useState<string | null>(null)

  const [stations, setStations] = useState<StationVO[]>([])
  const [stationsLoading, setStationsLoading] = useState(true)
  const [stationsError, setStationsError] = useState<string | null>(null)
  const [panelOpen, setPanelOpen] = useState(true)
  const [stationsStatus, setStationsStatus] = useState<Record<number, StationAvailabilityVO>>({})

  const [selectedStation, setSelectedStation] = useState<StationVO | null>(null)
  const [stationDetail, setStationDetail] = useState<StationAvailabilityVO | null>(null)


  const [detailLoading, setDetailLoading] = useState(false)

  // ========== Prediction Chart Related State ==========

  // 1. Store "all" historical data returned by API (30 days)
  const [fullStationHistory, setFullStationHistory] = useState<StationAvailabilityVO[]>([])
  const [historyRange, setHistoryRange] = useState<'4h' | '1d'>('4h')

  const [timeRange, setTimeRange] = useState<'history' | 'future_4h' | 'future_24h'>('history')
  const [predictionData, setPredictionData] = useState<PredictionChartData[]>([])
  const [chartLoading, setChartLoading] = useState(false)

  // 2. Use useMemo to dynamically filter data (no need to re-call API when switching buttons)
  const filteredHistory = useMemo(() => {
    if (fullStationHistory.length === 0) return [];

    // Filter by scrape time (requested_at), not JCDecaux last_update which can
    // stay frozen while a station's state is unchanged.
    return filterHistoryByRange(fullStationHistory, historyRange);
  }, [fullStationHistory, historyRange]);
  const displayedChartData: ReadonlyArray<StationAvailabilityVO | PredictionChartData> =
    timeRange === 'history' ? filteredHistory : predictionData

  const isHistoryMode = timeRange === 'history'
  const is4hActive = isHistoryMode ? historyRange === '4h' : timeRange === 'future_4h'
  const is24hActive = isHistoryMode ? historyRange === '1d' : timeRange === 'future_24h'
  const chartModeLabel = getChartModeLabel(timeRange, historyRange)

  // When selecting "Future Prediction", call backend API
  useEffect(() => {
    if (!selectedStation || timeRange === 'history') return
    
    let cancelled = false
    setChartLoading(true)
    
    const hours = timeRange === 'future_4h' ? 4 : 24
    
    getStationPredictionAPI(selectedStation.number, hours)
      .then(data => {
        if (!cancelled) setPredictionData(data)
      })
      .finally(() => {
        if (!cancelled) setChartLoading(false)
      })
      
    return () => { cancelled = true }
  }, [selectedStation, timeRange])


  // Journey Planner State
  const startInputRef = useRef<HTMLInputElement>(null)
  const endInputRef = useRef<HTMLInputElement>(null)
  const [startPoint, setStartPoint] = useState<{ lat: number; lng: number, address: string } | null>(null)
  const [endPoint, setEndPoint] = useState<{ lat: number; lng: number, address: string } | null>(null)
  const [journeyLoading, setJourneyLoading] = useState(false)
  const [journeyError, setJourneyError] = useState<string | null>(null)
  const [journeyResult, setJourneyResult] = useState<JourneyPlanResponse | null>(null)

  // References to Direction Renderers to clear them later
  const directionsRenderersRef = useRef<google.maps.DirectionsRenderer[]>([])
  // References for custom route markers
  const journeyMarkersRef = useRef<HTMLElement[]>([])

  // The live <gmp-map> element and its station markers. The map element is
  // created once and reused for the life of the page; station markers are
  // redrawn independently. Recreating <gmp-map> resets its center/zoom
  // attributes, which snaps the map back during a drag (the original bug).
  const gmpMapRef = useRef<google.maps.MapElement | null>(null)
  const stationMarkersRef = useRef<HTMLElement[]>([])
  const userMarkerRef = useRef<HTMLElement | null>(null)
  // Async geolocation must not override a newer drag. This one-shot intent
  // records whether a location result is still allowed to move the camera.
  const cameraIntentRef = useRef(createMapCameraIntent())
  // Marker tooltip state lives in refs so it survives marker redraws and can be
  // cleaned up without recreating the map element.
  const activeTooltipRef = useRef<HTMLDivElement | null>(null)
  const activeMarkerRef = useRef<HTMLElement | null>(null)
  const hideTimeoutIdRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Bumped once when the map's innerMap instance becomes available, so effects
  // that draw onto the map (station markers, journey routes) re-run against the
  // real instance instead of racing it.
  const [mapGeneration, setMapGeneration] = useState(0)



  const apiKey = import.meta.env.VITE_GOOGLE_MAPS_API_KEY
  const keyError =
    !apiKey || typeof apiKey !== 'string' || !apiKey.startsWith('AIza')
      ? 'Please set a valid VITE_GOOGLE_MAPS_API_KEY in .env'
      : null
  const error = keyError ?? loadError

  /**
   * [Call Google Maps API] Load Google Maps JavaScript SDK
   * - Request via dynamic <script> tag insertion: https://maps.googleapis.com/maps/api/js
   * - Use key, callback, libraries=maps,marker, v=beta and other parameters
   * - After successful loading, execute global callback, set scriptLoaded to true, triggering map render
   */
  useEffect(() => {
    if (keyError) return

    if (document.querySelector('script[src*="maps.googleapis.com"]')) {
      queueMicrotask(() => setScriptLoaded(true))
      return
    }

    window[GOOGLE_MAPS_CALLBACK] = () => setScriptLoaded(true)

    const script = document.createElement('script')
    script.src = `https://maps.googleapis.com/maps/api/js?key=${apiKey}&callback=${GOOGLE_MAPS_CALLBACK}&libraries=maps,marker,places,routes&language=en&v=beta`
    script.async = true
    script.onerror = () => setLoadError('Google Maps script failed to load')
    document.head.appendChild(script)

    return () => {
      script.remove()
      delete window[GOOGLE_MAPS_CALLBACK]
    }
  }, [apiKey, keyError])

  useEffect(() => {
    let cancelled = false
    queueMicrotask(() => {
      setStationsLoading(true)
      setStationsError(null)
    })
    
    // Send two API requests simultaneously
    Promise.all([getStationsAPI(), getStationsStatusAPI()])
      .then(([stationsData, statusData]) => {
        if (!cancelled) {
          setStations(stationsData)
          
          // Convert status array to Object dictionary: { station_number: status_data }
          const statusMap: Record<number, StationAvailabilityVO> = {}
          statusData.forEach(st => {
            statusMap[st.number] = st
          })
          setStationsStatus(statusMap)
        }
      })
      .catch((err) => {
        if (!cancelled) setStationsError(err instanceof Error ? err.message : 'Failed to load stations')
      })
      .finally(() => {
        if (!cancelled) setStationsLoading(false)
      })
      
    return () => {
      cancelled = true
    }
  }, [])

  /** Automatically locate to user's position when entering page */
  useEffect(() => {
    if (!navigator.geolocation) return
    const recenterRequestId = cameraIntentRef.current.beginRecenterRequest()
    queueMicrotask(() => {
      setLocationError(null)
      setLocationLoading(true)
    })
    navigator.geolocation.getCurrentPosition(
      (position) => {
        cameraIntentRef.current.completeRecenterRequest(recenterRequestId)
        setUserPosition({
          lat: position.coords.latitude,
          lng: position.coords.longitude,
        })
        setLocationLoading(false)
      },
      (err) => {
        setLocationError(formatLocationError(err.code))
        setLocationLoading(false)
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
    )
  }, [])

  // ---- Tooltip helpers (stable via useCallback, backed by refs) -----------------
  const setMarkerZIndex = useCallback((marker: HTMLElement, zIndex: number) => {
    marker.setAttribute('z-index', String(zIndex))
    marker.style.zIndex = String(zIndex)
    ;(marker as HTMLElement & { zIndex?: number }).zIndex = zIndex
  }, [])

  const clearHideTimeout = useCallback(() => {
    if (hideTimeoutIdRef.current) {
      clearTimeout(hideTimeoutIdRef.current)
      hideTimeoutIdRef.current = null
    }
  }, [])

  const showTooltip = useCallback((marker: HTMLElement, tooltip: HTMLDivElement) => {
    clearHideTimeout()
    if (activeTooltipRef.current && activeTooltipRef.current !== tooltip) {
      activeTooltipRef.current.classList.add('hidden')
    }
    if (activeMarkerRef.current && activeMarkerRef.current !== marker) {
      setMarkerZIndex(activeMarkerRef.current, MARKER_BASE_Z_INDEX)
    }
    tooltip.classList.remove('hidden')
    setMarkerZIndex(marker, MARKER_ACTIVE_Z_INDEX)
    activeTooltipRef.current = tooltip
    activeMarkerRef.current = marker
  }, [clearHideTimeout, setMarkerZIndex])

  /** Delayed hide, allows mouse to move from dot to tooltip without flickering */
  const hideTooltip = useCallback((marker: HTMLElement, tooltip: HTMLDivElement) => {
    clearHideTimeout()
    hideTimeoutIdRef.current = setTimeout(() => {
      tooltip.classList.add('hidden')
      setMarkerZIndex(marker, MARKER_BASE_Z_INDEX)
      if (activeTooltipRef.current === tooltip) activeTooltipRef.current = null
      if (activeMarkerRef.current === marker) activeMarkerRef.current = null
      hideTimeoutIdRef.current = null
    }, 150)
  }, [clearHideTimeout, setMarkerZIndex])

  /** Hide immediately (click toggle / click map blank area) */
  const hideTooltipNow = useCallback((marker: HTMLElement, tooltip: HTMLDivElement) => {
    clearHideTimeout()
    tooltip.classList.add('hidden')
    setMarkerZIndex(marker, MARKER_BASE_Z_INDEX)
    if (activeTooltipRef.current === tooltip) activeTooltipRef.current = null
    if (activeMarkerRef.current === marker) activeMarkerRef.current = null
  }, [clearHideTimeout, setMarkerZIndex])

  const resetChartState = useCallback(() => {
    setTimeRange('history')
    setHistoryRange('4h')
    setPredictionData([])
    setChartLoading(false)
  }, [])

  const selectStation = useCallback((s: StationVO) => {
    setDetailLoading(true)
    setStationDetail(null)
    resetChartState()
    setSelectedStation(s)
  }, [resetChartState])

  // ---- Map element creation (runs once when the SDK loads) ----------------------
  // The <gmp-map> element is created a single time and reused for the lifetime of
  // the page. Station markers and recenters are applied independently, so they
  // never rebuild the element. This is what prevents the map
  // from snapping back to its initial center while the user drags: the original
  // bug rebuilt <gmp-map> (re-asserting its center/zoom attributes) on every data
  // or location update, which interrupted and reverted in-flight drags.
  useEffect(() => {
    if (!scriptLoaded || !mapContainerRef.current || gmpMapRef.current) return

    const container = mapContainerRef.current
    container.innerHTML = ''

    // Setup Autocomplete
    if (typeof google !== 'undefined' && google.maps && google.maps.places) {
      if (startInputRef.current && !startInputRef.current.dataset.hasAutocomplete) {
        const startAutocomplete = new google.maps.places.Autocomplete(startInputRef.current)
        startAutocomplete.addListener('place_changed', () => {
          const place = startAutocomplete.getPlace()
          if (place.geometry && place.geometry.location) {
            setStartPoint({
              lat: place.geometry.location.lat(),
              lng: place.geometry.location.lng(),
              address: place.formatted_address || place.name || ''
            })
          }
        })
        startInputRef.current.dataset.hasAutocomplete = 'true'
      }
      if (endInputRef.current && !endInputRef.current.dataset.hasAutocomplete) {
        const endAutocomplete = new google.maps.places.Autocomplete(endInputRef.current)
        endAutocomplete.addListener('place_changed', () => {
          const place = endAutocomplete.getPlace()
          if (place.geometry && place.geometry.location) {
            setEndPoint({
              lat: place.geometry.location.lat(),
              lng: place.geometry.location.lng(),
              address: place.formatted_address || place.name || ''
            })
          }
        })
        endInputRef.current.dataset.hasAutocomplete = 'true'
      }
    }

    /* Create map root node: <gmp-map> registered by Google Maps JS SDK, mounted and rendered by SDK.
       Initialized to the default view; the user's resolved location is applied by the
       recenter effect (never by rebuilding this element). */
    const gmpMap = document.createElement('gmp-map') as google.maps.MapElement
    gmpMap.setAttribute('center', DEFAULT_CENTER)
    gmpMap.setAttribute('zoom', String(DEFAULT_ZOOM))
    gmpMap.setAttribute('map-id', DEMO_MAP_ID)
    gmpMap.style.height = '100%'
    gmpMap.style.width = '100%'
    gmpMap.style.minHeight = '0'

    gmpMap.addEventListener('click', () => {
      if (activeTooltipRef.current && activeMarkerRef.current) {
        hideTooltipNow(activeMarkerRef.current, activeTooltipRef.current)
      }
    })

    /* Mount map root node to DOM: triggers <gmp-map> rendering here, base map drawn by Google Maps API */
    container.appendChild(gmpMap)
    gmpMapRef.current = gmpMap

    /** Streamline Google default controls: via SDK exposed innerMap.setOptions keep only zoom, disable others.
       Poll until innerMap becomes available rather than giving up after a fixed number of retries: on slow
       networks/devices the web component can take longer than ~1s to expose innerMap, and abandoning the wait
       would leave mapGeneration never incremented, so the recenter / station-marker / journey-route effects
       (which key off it) would never run and the user would be stuck on the default view. */
    let polling = true
    let pendingTimer: ReturnType<typeof setTimeout> | null = null
    let dragStartListener: google.maps.MapsEventListener | null = null
    const applyMapOptions = () => {
      const mapEl = gmpMapRef.current
      if (!polling) return
      if (mapEl?.innerMap) {
        mapEl.innerMap.setOptions({
          disableDefaultUI: true,
          zoomControl: true,
          mapTypeControl: false,
          streetViewControl: false,
          fullscreenControl: false,
        })
        // A drag is the newest camera intent. Invalidate a geolocation result
        // that is still in flight (or waiting for this map instance) so it
        // cannot jump the camera away from the user's chosen position.
        dragStartListener = mapEl.innerMap.addListener('dragstart', () => {
          cameraIntentRef.current.cancelPendingRecenter()
        })
        // Signal that the map instance is ready (innerMap exists), so
        // map-drawing effects (station markers, journey routes) re-run on it.
        setMapGeneration((g) => g + 1)
        return
      }
      pendingTimer = setTimeout(applyMapOptions, 50)
    }
    setTimeout(applyMapOptions, 0)

    return () => {
      polling = false
      if (pendingTimer) clearTimeout(pendingTimer)
      dragStartListener?.remove()
      gmpMapRef.current = null
      container.innerHTML = ''
    }
  }, [scriptLoaded, hideTooltipNow])

  // ---- Recenters & user marker (runs when the resolved position changes) --------
  // The location marker always follows the resolved position. Camera movement is
  // one-shot and is skipped when a newer drag invalidated the request, preventing
  // a late geolocation callback from interrupting the user's first interaction.
  useEffect(() => {
    if (!userPosition) return
    const mapEl = gmpMapRef.current
    if (!mapEl?.innerMap) return

    // Add or move the user-location marker without touching station markers.
    let userMarker = userMarkerRef.current
    if (!userMarker || !mapEl!.contains(userMarker)) {
      userMarker = document.createElement('gmp-advanced-marker')
      userMarker.setAttribute('title', 'My Location')
      userMarker.setAttribute(
        'position',
        `${userPosition.lat},${userPosition.lng}`
      )
      mapEl!.insertBefore(userMarker, mapEl!.firstChild)
      userMarkerRef.current = userMarker
    } else {
      userMarker.setAttribute(
        'position',
        `${userPosition.lat},${userPosition.lng}`
      )
    }

    if (cameraIntentRef.current.consumePendingRecenter()) {
      // Use MapElement's public camera properties so the component state and
      // its inner map cannot diverge and reassert a stale default view later.
      mapEl.center = { lat: userPosition.lat, lng: userPosition.lng }
      mapEl.zoom = USER_ZOOM
    }
  }, [userPosition, mapGeneration])

  // ---- Station markers (redrawn when stations/status/map change) ----------------
  // Markers are removed and re-added to reflect status colors, but the map element
  // itself is untouched, so an in-progress drag is never interrupted.
  useEffect(() => {
    const mapEl = gmpMapRef.current
    if (!mapEl) return

    // Clear previous station markers.
    stationMarkersRef.current.forEach((m) => m.remove())
    stationMarkersRef.current = []

    if (activeTooltipRef.current && activeMarkerRef.current) {
      hideTooltipNow(activeMarkerRef.current, activeTooltipRef.current)
    }

    /* Station markers: one gmp-advanced-marker per station, with custom content (icon + tooltip) */
    stations.forEach((s) => {
      const marker = document.createElement('gmp-advanced-marker')
      marker.setAttribute('position', `${s.latitude},${s.longitude}`)
      marker.setAttribute('title', s.name)
      marker.setAttribute('gmp-clickable', 'true')
      setMarkerZIndex(marker, MARKER_BASE_Z_INDEX)

      const markerContent = document.createElement('div')
      markerContent.className = 'relative flex items-center justify-center'
      markerContent.style.cursor = 'pointer'
      markerContent.tabIndex = 0
      markerContent.setAttribute('aria-label', s.name)

      const currentStatus = stationsStatus[s.number]

      let bgColorClass = 'bg-gray-400' // Default color: gray
      if (currentStatus) {
        if (currentStatus.available_bikes === 0) {
          bgColorClass = 'bg-red-500' // No bikes -> Red
        } else if (currentStatus.available_bikes <= 5) {
          bgColorClass = 'bg-yellow-400' // Running low (less than 5) -> Yellow
        } else {
          bgColorClass = 'bg-[#a3c661]' // More than 5 -> Green (using the nice theme green)
        }
      }

      const bikeIcon = document.createElement('div')
      bikeIcon.className = `relative z-10 flex h-7 w-7 items-center justify-center rounded-full border-2 border-white text-white shadow-sm ${bgColorClass}`

      bikeIcon.innerHTML = `
        <svg viewBox="0 0 80 80" fill="currentColor" stroke="currentColor" stroke-width="2" class="h-4 w-4">
          <path d="M63,34a16,16,0,0,0-3.19.32L57,23.87V16h8a1,1,0,0,0,0-2H56a1,1,0,0,0-1,1v8H31V20h5a1,1,0,0,0,0-2H24a1,1,0,0,0,0,2h5v3.76L23.25,35.27A16,16,0,1,0,33,51h7a1,1,0,0,0,.85-.48l14.79-24,2.25,8.35A16,16,0,1,0,63,34ZM17,64a14,14,0,0,1,0-28,13.84,13.84,0,0,1,5.35,1.07L16.11,49.55A1,1,0,0,0,17,51H31A14,14,0,0,1,17,64Zm1.62-15,5.51-11A14,14,0,0,1,31,49Zm20.82,0H33A16,16,0,0,0,25,36.18L30.62,25H54.21ZM63,64a14,14,0,0,1-4.59-27.21L62,50.26A1,1,0,0,0,63,51a1.15,1.15,0,0,0,.26,0A1,1,0,0,0,64,49.74L60.34,36.26A13.71,13.71,0,0,1,63,36a14,14,0,0,1,0,28Z"/>
        </svg>
      `

      const tooltip = document.createElement('div')
      tooltip.className =
        'hidden absolute bottom-[calc(100%+12px)] left-1/2 z-[99999] min-w-[240px] max-w-[280px] -translate-x-1/2 rounded-lg border border-border bg-background/95 px-4 py-3 text-left shadow-lg backdrop-blur'

      const title = document.createElement('div')
      title.className = 'font-medium text-foreground'
      title.textContent = s.name

      const address = document.createElement('div')
      address.className = 'mt-1 truncate text-xs text-muted-foreground'
      address.title = s.address
      address.textContent = s.address



      const bikesLine = document.createElement('div')
      bikesLine.className = 'mt-2 text-sm font-semibold text-[#a3c661]'
      bikesLine.textContent = currentStatus
        ? `🚲 Bikes: ${currentStatus.available_bikes}`
        : '🚲 Bikes: --'

      const standsLine = document.createElement('div')
      standsLine.className = 'mt-1 text-sm font-semibold text-[#f1c25f]'
      standsLine.textContent = currentStatus
        ? `🅿️ Stands: ${currentStatus.available_bike_stands}`
        : '🅿️ Stands: --'

      const arrow = document.createElement('div')
      arrow.className =
        'absolute left-1/2 top-full h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rotate-45 border-r border-b border-border bg-background/95'

      tooltip.append(title, bikesLine, standsLine, arrow)
      markerContent.append(bikeIcon, tooltip)

      const openStationInfo = () => showTooltip(marker, tooltip)
      const closeStationInfo = () => hideTooltip(marker, tooltip)
      const toggleStationInfo = () => {
        if (tooltip.classList.contains('hidden')) {
          showTooltip(marker, tooltip)
        } else {
          hideTooltipNow(marker, tooltip)
        }
      }

      markerContent.addEventListener('pointerenter', openStationInfo)
      markerContent.addEventListener('pointerleave', closeStationInfo)
      markerContent.addEventListener('focus', openStationInfo)
      markerContent.addEventListener('blur', closeStationInfo)
      markerContent.addEventListener('click', (event) => {
        event.stopPropagation()
        toggleStationInfo()
        selectStation(s)
      })
      marker.addEventListener('gmp-click', () => {
        toggleStationInfo()
        selectStation(s)
      })

      marker.appendChild(markerContent)
      mapEl.appendChild(marker)
      stationMarkersRef.current.push(marker)
    })
  }, [stations, stationsStatus, mapGeneration, showTooltip, hideTooltip, hideTooltipNow, selectStation, setMarkerZIndex])


  // When clicking station, fetch "complete" parking data and history from Flask backend
  useEffect(() => {
    if (!selectedStation) return
    let cancelled = false
    setDetailLoading(true)

    // Here we don't pass range parameter, directly get all
    getStationAvailabilityAPI(selectedStation.number)
      .then((data) => {
        if (!cancelled) {
          // 1. Sort data by scrape time (requested_at) from oldest to newest
          const sortedData = sortHistoryByRequestedAt(data)

          // 2. Store sorted "complete data" into new State
          setFullStationHistory(sortedData)

          // 3. The last entry in the array is the newest data
          if (sortedData.length > 0) {
            setStationDetail(sortedData[sortedData.length - 1])
          } else {
            setStationDetail(null)
          }
        }
      })
      .catch((err) => {
        console.error('Failed to fetch station details:', err)
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [selectedStation])


  // Listen for journeyResult changes, draw route
  useEffect(() => {
    if (!scriptLoaded) return
    const mapEl = gmpMapRef.current
    if (!mapEl || !mapEl.innerMap || typeof google === 'undefined') return

    // Clear old routes before each draw
    directionsRenderersRef.current.forEach(renderer => renderer.setMap(null))
    directionsRenderersRef.current = []

    // Clear custom route markers
    journeyMarkersRef.current.forEach(marker => marker.remove())
    journeyMarkersRef.current = []

    if (!journeyResult) return

    const { route_info, search_context } = journeyResult
    const directionsService = new google.maps.DirectionsService()

    const drawRoute = (origin: google.maps.LatLngLiteral, destination: google.maps.LatLngLiteral, travelMode: string, polylineOptions: google.maps.PolylineOptions) => {
      const renderer = new google.maps.DirectionsRenderer({
        map: mapEl.innerMap,
        suppressMarkers: true,
        preserveViewport: true,
        polylineOptions
      })
      directionsRenderersRef.current.push(renderer)

      directionsService.route(
        {
          origin,
          destination,
          travelMode: travelMode as google.maps.TravelMode
        },
        (result, status) => {
          if (status === 'OK' && result) {
            renderer.setDirections(result)
          } else {
            console.error(`Directions request failed due to ${status}`)
          }
        }
      )
    }

    // First leg: Walking (start -> first station)
    drawRoute(
      { lat: search_context.start_resolved.lat, lng: search_context.start_resolved.lon },
      { lat: route_info.start_station.coords.lat, lng: route_info.start_station.coords.lon },
      'WALKING',
      {
        strokeOpacity: 0,
        icons: [{ icon: { path: 'M 0,-1 0,1', strokeOpacity: 1.0, scale: 3, strokeColor: '#003459', strokeWeight: 5 }, offset: '0', repeat: '16px' }]
      }
    )

    // Second leg: Biking (first station -> second station)
    drawRoute(
      { lat: route_info.start_station.coords.lat, lng: route_info.start_station.coords.lon },
      { lat: route_info.end_station.coords.lat, lng: route_info.end_station.coords.lon },
      'BICYCLING',
      { strokeColor: '#00A8E8', strokeOpacity: 1.0, strokeWeight: 8 }
    )

    // Third leg: Walking (second station -> end)
    drawRoute(
      { lat: route_info.end_station.coords.lat, lng: route_info.end_station.coords.lon },
      { lat: search_context.end_resolved.lat, lng: search_context.end_resolved.lon },
      'WALKING',
      {
        strokeOpacity: 0,
        icons: [{ icon: { path: 'M 0,-1 0,1', strokeOpacity: 1.0, scale: 3, strokeColor: '#003459', strokeWeight: 5 }, offset: '0', repeat: '16px' }]
      }
    )

    // Draw 4 custom key point markers
    const createMarker = (position: google.maps.LatLngLiteral, title: string, isStation: boolean) => {
      const marker = document.createElement('gmp-advanced-marker')
      marker.setAttribute('position', `${position.lat},${position.lng}`)
      marker.setAttribute('title', title)
      
      // 🌟 Key: Set super high z-index to overlay on top of dynamic stations that would change color
      marker.style.zIndex = '999999'

      const iconDiv = document.createElement('div')

      if (isStation) {
        // If it's a station in the journey: display green bike icon (directly overlay on original station)
        iconDiv.className = 'relative z-10 flex h-10 w-10 items-center justify-center rounded-full border-4 border-white bg-[#00A8E8] text-white shadow-[0_0_15px_rgba(0,0,0,0.3)]'
        iconDiv.innerHTML = `
          <svg viewBox="0 0 80 80" fill="currentColor" stroke="currentColor" stroke-width="2" class="h-6 w-6">
            <path d="M63,34a16,16,0,0,0-3.19.32L57,23.87V16h8a1,1,0,0,0,0-2H56a1,1,0,0,0-1,1v8H31V20h5a1,1,0,0,0,0-2H24a1,1,0,0,0,0,2h5v3.76L23.25,35.27A16,16,0,1,0,33,51h7a1,1,0,0,0,.85-.48l14.79-24,2.25,8.35A16,16,0,1,0,63,34ZM17,64a14,14,0,0,1,0-28,13.84,13.84,0,0,1,5.35,1.07L16.11,49.55A1,1,0,0,0,17,51H31A14,14,0,0,1,17,64Zm1.62-15,5.51-11A14,14,0,0,1,31,49Zm20.82,0H33A16,16,0,0,0,25,36.18L30.62,25H54.21ZM63,64a14,14,0,0,1-4.59-27.21L62,50.26A1,1,0,0,0,63,51a1.15,1.15,0,0,0,.26,0A1,1,0,0,0,64,49.74L60.34,36.26A13.71,13.71,0,0,1,63,36a14,14,0,0,1,0,28Z"/>
          </svg>
        `
      } else {
        // If pure start/end point: display small red dot
        iconDiv.className = 'h-5 w-5 rounded-full border-4 border-white bg-red-500 shadow-md'
      }

      marker.appendChild(iconDiv)
      mapEl.appendChild(marker)
      journeyMarkersRef.current.push(marker)
    }

    createMarker({ lat: search_context.start_resolved.lat, lng: search_context.start_resolved.lon }, 'Start', false)
    createMarker({ lat: route_info.start_station.coords.lat, lng: route_info.start_station.coords.lon }, route_info.start_station.name, true)
    createMarker({ lat: route_info.end_station.coords.lat, lng: route_info.end_station.coords.lon }, route_info.end_station.name, true)
    createMarker({ lat: search_context.end_resolved.lat, lng: search_context.end_resolved.lon }, 'End', false)

    // Zoom map to fit all route points
    const bounds = new google.maps.LatLngBounds()
    bounds.extend({ lat: search_context.start_resolved.lat, lng: search_context.start_resolved.lon })
    bounds.extend({ lat: route_info.start_station.coords.lat, lng: route_info.start_station.coords.lon })
    bounds.extend({ lat: route_info.end_station.coords.lat, lng: route_info.end_station.coords.lon })
    bounds.extend({ lat: search_context.end_resolved.lat, lng: search_context.end_resolved.lon })

    mapEl.innerMap.fitBounds(bounds, { top: 80, bottom: 80, left: 340, right: 80 })

  }, [journeyResult, scriptLoaded, stations, mapGeneration])

  const handleLocate = () => {
    if (!navigator.geolocation) {
      setLocationError('Your browser does not support geolocation')
      return
    }
    setLocationError(null)
    setLocationLoading(true)
    const recenterRequestId = cameraIntentRef.current.beginRecenterRequest()
    navigator.geolocation.getCurrentPosition(
      (position) => {
        cameraIntentRef.current.completeRecenterRequest(recenterRequestId)
        setUserPosition({
          lat: position.coords.latitude,
          lng: position.coords.longitude,
        })
        setLocationLoading(false)
      },
      (err) => {
        setLocationError(formatLocationError(err.code))
        setLocationLoading(false)
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
    )
  }

  const handlePlanJourney = async () => {
    if (!startPoint || !endPoint) {
      setJourneyError('Please select both Start and End points from the dropdown.')
      return
    }

    setJourneyLoading(true)
    setJourneyError(null)
    setJourneyResult(null)

    try {
      const response = await planJourneyAPI({
        start: { lat: startPoint.lat, lon: startPoint.lng },
        end: { lat: endPoint.lat, lon: endPoint.lng }
      })
      setJourneyResult(response.data)
    } catch (err: unknown) {
      if (err instanceof Error) {
        setJourneyError(err.message || 'Failed to plan journey.')
      } else {
        setJourneyError('Failed to plan journey.')
      }
    } finally {
      setJourneyLoading(false)
    }
  }

  return (
    <div className="relative w-full h-screen min-h-0">
      {/* Map fills the entire page */}
      <div className="absolute inset-0 z-0">
        {error ? (
          <div className="flex h-full items-center justify-center p-8">
            <div className="rounded-xl border border-amber-200 bg-amber-50 p-6 text-amber-800 text-sm max-w-md">
              {error}
            </div>
          </div>
        ) : (
          <div
            ref={mapContainerRef}
            className="h-full w-full bg-gray-100"
            style={{ minHeight: 0 }}
          />
        )}
      </div>

      {/* Prominent non-blocking stations loading / error overlay */}
      {(stationsLoading || (!stationsLoading && stationsError)) && (
        <div className="pointer-events-none absolute left-1/2 top-24 z-30 w-max max-w-[calc(100vw-2rem)] -translate-x-1/2">
          {stationsLoading ? (
            <div
              role="status"
              aria-live="polite"
              className="flex items-center gap-3 rounded-2xl border border-white/60 bg-white/95 px-5 py-3.5 shadow-xl backdrop-blur"
            >
              <span aria-hidden="true" className="h-5 w-5 shrink-0 animate-spin rounded-full border-2 border-[#00A8E8] border-t-transparent" />
              <div>
                <p className="text-sm font-semibold text-foreground">Loading stations...</p>
                <p className="text-xs text-muted-foreground">Fetching station locations and live availability</p>
              </div>
            </div>
          ) : (
            <div
              role="alert"
              className="pointer-events-auto flex items-center gap-3 rounded-2xl border border-amber-200 bg-white/95 px-4 py-3 shadow-xl backdrop-blur"
            >
              <svg
                aria-hidden="true" className="h-5 w-5 shrink-0 text-amber-500"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <circle cx="12" cy="12" r="10" />
                <line x1="12" y1="8" x2="12" y2="12" />
                <line x1="12" y1="16" x2="12.01" y2="16" />
              </svg>
              <div>
                <p className="text-sm font-semibold text-foreground">Couldn&apos;t load stations</p>
                <p className="text-xs text-muted-foreground">{stationsError}</p>
              </div>
              <button
                type="button"
                onClick={() => setStationsError(null)}
                aria-label="Dismiss stations error"
                className="ml-1 rounded-lg p-1 text-muted-foreground transition hover:bg-gray-100 hover:text-foreground cursor-pointer"
              >
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M18 6 6 18" />
                  <path d="m6 6 12 12" />
                </svg>
              </button>
            </div>
          )}
        </div>
      )}

      {/* Left floating panel: station + location + weather combined */}
      <div
        className={`absolute top-24 left-4 bottom-10 z-20 w-72 pointer-events-auto rounded-2xl bg-white/90 backdrop-blur-sm shadow-lg p-4 flex flex-col overflow-visible transition-transform duration-300 ease-in-out ${panelOpen ? 'translate-x-0' : '-translate-x-[calc(100%+16px)]'}`}
      >
        {/* Panel toggle button — attached to panel right side */}
        <button
          type="button"
          onClick={() => setPanelOpen((v) => !v)}
          className="absolute -right-6 top-6 flex h-12 w-6 items-center justify-center rounded-r-lg rounded-l-none bg-white/90 backdrop-blur-sm shadow-[2px_1px_6px_-2px_rgba(0,0,0,0.12)] cursor-pointer"
        >
          <svg
            className={`h-4 w-4 text-gray-400 transition-transform duration-300 ${panelOpen ? '' : 'rotate-180'}`}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </button>

        {/* Station info */}
        <div className="flex items-center gap-2 mb-3">
          <span className="text-sm font-semibold text-foreground">Maps</span>
          {!stationsLoading && stationsError && (
            <span className="text-xs text-amber-600">{stationsError}</span>
          )}
          {!stationsLoading && !stationsError && (
            <span className="text-xs text-muted-foreground">{stations.length} stations</span>
          )}
        </div>

        {/* Locate button */}
        <button
          type="button"
          onClick={handleLocate}
          disabled={locationLoading}
          className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-[#00A8E8] px-3 py-2 text-sm font-medium text-white shadow transition hover:bg-[#007EA7] disabled:opacity-60 disabled:cursor-not-allowed"
        >
          {locationLoading ? (
            <>
              <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-white border-t-transparent" />
              Locating...
            </>
          ) : (
            <>
              <svg
                className="h-4 w-4"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z" />
                <circle cx="12" cy="10" r="3" />
              </svg>
              Locate me
            </>
          )}
        </button>
        {userPosition && (
          <div className="mt-1.5 text-xs text-muted-foreground text-center">
            {userPosition.lat.toFixed(5)}, {userPosition.lng.toFixed(5)}
          </div>
        )}
        {locationError && (
          <div className="mt-1.5 text-xs text-amber-600 text-center">{locationError}</div>
        )}

        {/* Flexible spacer */}
        <div className="flex-1 min-h-0" />

        {/* Divider line */}
        <div className="my-3 border-t border-gray-200/60" />

        {/* Journey Planner */}
        <div className="mb-3">
          <div className="text-sm font-semibold text-foreground mb-2">Journey Planner</div>
          <div className="space-y-2">
            <input
              ref={startInputRef}
              type="text"
              placeholder="Start Point"
              className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00A8E8]"
              onChange={(e) => {
                if (!e.target.value) setStartPoint(null)
              }}
            />
            <input
              ref={endInputRef}
              type="text"
              placeholder="End Point"
              className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00A8E8]"
              onChange={(e) => {
                if (!e.target.value) setEndPoint(null)
              }}
            />
            <button
              type="button"
              onClick={handlePlanJourney}
              disabled={journeyLoading || !startPoint || !endPoint}
              className="w-full inline-flex items-center justify-center rounded-xl bg-[#00A8E8] px-3 py-2 text-sm font-medium text-white shadow transition hover:bg-[#007EA7] disabled:opacity-60 disabled:cursor-not-allowed"
            >
              {journeyLoading ? 'Planning...' : 'Plan Journey'}
            </button>
            {journeyError && <div className="text-xs text-amber-600 text-center">{journeyError}</div>}
            {journeyResult && (
              <div className="mt-2 text-xs border border-green-200 bg-green-50 p-2 rounded-md">
                <div className="font-semibold text-green-800">Journey Found</div>
                <div className="text-green-700 mt-1">Total Time: {Math.ceil(journeyResult.route_info.total_duration / 60)} mins</div>
                <div className="text-green-700 mt-1 truncate">Start Station: {journeyResult.route_info.start_station.name}</div>
                <div className="text-green-700 mt-1 truncate">End Station: {journeyResult.route_info.end_station.name}</div>
              </div>
            )}
          </div>
        </div>

        {/* Divider line */}
        <div className="mb-3 border-t border-gray-200/60" />

        {/* Weather */}
        <Weather />
      </div>


      {/* Station detail popup panel (centered display) */}
      {selectedStation && (
        <>
          {/* Semi-transparent black overlay, click to close */}
          <div
            className="absolute inset-0 z-30 bg-black/20 backdrop-blur-sm"
            onClick={() => setSelectedStation(null)}
          />

          {/* Centered white window */}
          <div className="absolute top-1/2 left-1/2 z-40 w-[90%] max-w-[460px] -translate-x-1/2 -translate-y-1/2 rounded-2xl bg-white p-6 shadow-2xl">

            {/* Top title and close button */}
            <div className="relative mb-6 flex items-center justify-center">
              <h2 className="text-xl font-bold text-gray-900 flex items-center gap-2">
                {selectedStation.name}
                {/* Status dot: loading (pulsing gray) -> no data (dark gray) -> no bikes (red) -> has bikes (green) */}
                <span
                  className={`h-3.5 w-3.5 rounded-full shadow-sm ${detailLoading
                    ? 'bg-gray-300 animate-pulse' // Loading: light gray + breathing animation
                      : !stationDetail
                        ? 'bg-gray-400'               // API failed or no data: dark gray
                        : stationDetail.available_bikes === 0
                          ? 'bg-red-500'                // Confirmed no bikes: red
                          : 'bg-[#a3c661]'              // Confirmed has bikes: green
                    }`}
                ></span>
              </h2>
              <button
                onClick={() => setSelectedStation(null)}
                className="absolute right-0 top-1/2 -translate-y-1/2 text-black hover:text-gray-600 transition-colors"
              >
                <svg className="h-7 w-7" viewBox="0 0 24 24" fill="currentColor">
                  <path fillRule="evenodd" d="M12 2.25c-5.385 0-9.75 4.365-9.75 9.75s4.365 9.75 9.75 9.75 9.75-4.365 9.75-9.75S17.385 2.25 12 2.25zm-1.72 6.97a.75.75 0 10-1.06 1.06L10.94 12l-1.72 1.72a.75.75 0 101.06 1.06L12 13.06l1.72 1.72a.75.75 0 101.06-1.06L13.06 12l1.72-1.72a.75.75 0 10-1.06-1.06L12 10.94l-1.72-1.72z" clipRule="evenodd" />
                </svg>
              </button>
            </div>

            {/* Data section */}
            <div className="mb-2 flex flex-col gap-3">
              {/* Bikes Available */}
              <div className="flex items-center rounded-xl border border-gray-400 py-3 px-5">
                <div className="text-3xl text-black">
                  <svg className="h-8 w-8" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="5.5" cy="17.5" r="3.5" /><circle cx="18.5" cy="17.5" r="3.5" /><path d="M15 6a1 1 0 1 0 0-2 1 1 0 0 0 0 2zm-3 11.5V14l-3-3 4-3 2 3h2" />
                  </svg>
                </div>
                <div className="w-20 text-center text-[2.5rem] font-medium text-[#a3c661]">
                  {/* Dynamically display data, show -- when loading */}
                  {detailLoading ? '--' : (stationDetail?.available_bikes ?? '--')}
                </div>
                <div className="ml-4 text-xl text-gray-800">Bikes Available</div>
              </div>

              {/* Stands Free */}
              <div className="flex items-center rounded-xl border border-gray-400 py-3 px-5">
                <div className="text-[2.2rem] font-bold text-black pl-1.5 pr-1">P</div>
                <div className="w-20 text-center text-[2.5rem] font-medium text-[#f1c25f]">
                  {/* Dynamically display data, show -- when loading */}
                  {detailLoading ? '--' : (stationDetail?.available_bike_stands ?? '--')}
                </div>
                <div className="ml-4 text-xl text-gray-800">Stands Free</div>
              </div>
            </div>

            {/* Update time */}
            <div className="mb-4 text-right text-xs text-gray-400 pr-1">
              {stationDetail?.last_update
                ? `Updated: ${formatUpdateTime(stationDetail.last_update)}`
                : 'Updated: --'}
            </div>

            {/* History chart and prediction section */}
            <div className="overflow-hidden rounded-xl border border-gray-400">
              
              {/* === Top toggle section === */}
              <div className="flex flex-col bg-[#007EA7] text-white">
                {/* First row: History vs Prediction */}
                <div className="flex gap-1 p-1" role="tablist" aria-label="Chart data type">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isHistoryMode}
                    className={chartPrimaryTabClass(isHistoryMode)}
                    onClick={() => setTimeRange('history')}
                  >
                    Historic Data
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={!isHistoryMode}
                    className={chartPrimaryTabClass(!isHistoryMode)}
                    onClick={() => {
                      setTimeRange(historyRange === '4h' ? 'future_4h' : 'future_24h')
                    }}
                  >
                    Prediction 🔮
                  </button>
                </div>

                {/* Second row: 4H / 24H range (always visible) */}
                <div className="flex gap-1 bg-white/20 p-1 mx-1 mb-1 rounded-lg" role="tablist" aria-label="Chart time range">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={is4hActive}
                    className={chartSecondaryTabClass(is4hActive)}
                    onClick={() => {
                      if (isHistoryMode) setHistoryRange('4h')
                      else setTimeRange('future_4h')
                    }}
                  >
                    4H
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={is24hActive}
                    className={chartSecondaryTabClass(is24hActive)}
                    onClick={() => {
                      if (isHistoryMode) setHistoryRange('1d')
                      else setTimeRange('future_24h')
                    }}
                  >
                    24H
                  </button>
                </div>
              </div>

              {/* === Chart render area === */}
              <div className="flex h-56 w-full flex-col bg-white p-2">
                <div className="mb-1 flex shrink-0 justify-center">
                  <span
                    className={`text-xs font-medium px-2 py-0.5 rounded-full ${
                      isHistoryMode
                        ? 'bg-[#007EA7]/15 text-[#007EA7]'
                        : 'bg-violet-100 text-violet-700'
                    }`}
                  >
                    {chartModeLabel}
                  </span>
                </div>
                {chartLoading ? (
                  <div className="flex min-h-0 flex-1 w-full items-center justify-center text-gray-400 text-sm">
                    <span className={`inline-block h-4 w-4 animate-spin rounded-full border-2 border-t-transparent mr-2 ${
                      isHistoryMode ? 'border-[#007EA7]' : 'border-violet-600'
                    }`} />
                    Loading AI Prediction...
                  </div>
                ) : displayedChartData.length > 0 ? (
                  <div className="min-h-0 flex-1">
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart
                      data={displayedChartData}
                      margin={{ top: 10, right: 10, left: -25, bottom: 0 }}
                    >
                      <defs>
                        <linearGradient id="colorBikes" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="#007EA7" stopOpacity={0.8} />
                          <stop offset="95%" stopColor="#007EA7" stopOpacity={0} />
                        </linearGradient>
                        <linearGradient id="colorBikesPrediction" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="#7C3AED" stopOpacity={0.8} />
                          <stop offset="95%" stopColor="#7C3AED" stopOpacity={0} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e5e7eb" />

                      <XAxis
                        dataKey={isHistoryMode ? "requested_at" : "forecastTime"}
                        tickFormatter={(tick: string | number) => {
                          if (!tick) return '';
                          return formatChartAxisTime(parseBackendUtcDateTime(tick));
                        }}
                        tick={{ fontSize: 12, fill: '#6b7280' }}
                        axisLine={false}
                        tickLine={false}
                        minTickGap={20} 
                      />

                      <YAxis
                        tick={{ fontSize: 12, fill: '#6b7280' }}
                        axisLine={false}
                        tickLine={false}
                        allowDecimals={false}
                      />

                      <Tooltip
                        labelFormatter={(label) => {
                          const prefix = isHistoryMode ? '' : 'Predicted · '
                          return `${prefix}${formatChartTooltipTime(parseBackendUtcDateTime(String(label)))}`
                        }}
                        formatter={(value) => [value, isHistoryMode ? 'Available Bikes' : 'Predicted Bikes 🔮']}
                      />

                      <Area
                        type="monotone"
                        dataKey={isHistoryMode ? "available_bikes" : "bikes"}
                        stroke={isHistoryMode ? "#007EA7" : "#7C3AED"}
                        strokeWidth={2}
                        strokeDasharray={isHistoryMode ? "0" : "5 5"}
                        fillOpacity={1}
                        fill={isHistoryMode ? "url(#colorBikes)" : "url(#colorBikesPrediction)"}
                      />
                    </AreaChart>
                  </ResponsiveContainer>
                  </div>
                ) : (
                  <div className="flex min-h-0 flex-1 w-full items-center justify-center text-gray-400 text-sm">
                    {detailLoading ? 'Loading data...' : 'No data available'}
                  </div>
                )}
              </div>
            </div>
          </div>
        </>
      )}

      {/* Maps page specific: small fixed footer */}
      <footer className="fixed bottom-0 left-0 right-0 z-10 border-t border-border/50 bg-background/95 py-2 px-4 text-center text-xs text-muted-foreground backdrop-blur sm:px-6">
        © 2026 UCDSE. All rights reserved. Built with using React + Vite + Tailwind
      </footer>
    </div>
  )
}
