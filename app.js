// ==========================================
// State Management
// ==========================================
let currentProperty = null;
let currentGalleryIndex = 0;
let selectedStartDate = null;
let selectedEndDate = null;
let currentCalendarMonth = new Date();

/** Synced nights from data/availability-{id}.json (iCal); merged with config unavailableDates. */
const syncedUnavailableByListingId = {};

/** Synced daily prices from data/pricing-{id}.json (PriceLabs). Empty object = no PriceLabs data for that listing yet; getAdjustedRate() falls back to config.seasonalAdjustments. */
const syncedPricingByListingId = {};

// ==========================================
// SEO Helper Functions
// ==========================================
const SEO_CONFIG = {
    siteName: 'StayAtFlorida',
    siteTagline: 'Luxury Beachfront Vacation Homes',
    /** Browser tab + bookmark title (always; listing pages still use property titles for og/twitter). */
    defaultTitle: 'StayAtFlorida | Luxury Beachfront Vacation Homes',
    /** ~155 chars — Bing/Google tools expect roughly 25–160 for meta description. */
    defaultDescription: 'Book luxury owner-hosted beachfront vacation homes on Florida’s Gulf Coast with StayAtFlorida. Enjoy direct beach access, Gulf views, resort amenities, and direct-booking savings.',
    defaultOgImage: 'images/og/default.jpg?v=postcard-v1'
};

/** Absolute URL for an asset path or full URL (uses SITE_BASE_URL from config.js). */
function absoluteUrl(pathOrUrl) {
    if (pathOrUrl == null || pathOrUrl === '') return '';
    const s = String(pathOrUrl).trim();
    if (/^https?:\/\//i.test(s)) return s;
    const base = typeof SITE_BASE_URL === 'string' ? SITE_BASE_URL.replace(/\/$/, '') : '';
    const path = s.startsWith('/') ? s : `/${s}`;
    return base ? `${base}${path}` : s;
}

function getSiteBaseHref() {
    return typeof SITE_BASE_URL === 'string' ? `${SITE_BASE_URL.replace(/\/$/, '')}/` : '/';
}

/** Relative path used for SPA history entries (keeps URL bar in sync with canonical). */
function getListingRelativePath(propertyId) {
    return `/listing-${encodeURIComponent(propertyId)}.html`;
}

function getListingCanonicalUrl(propertyId) {
    const base = typeof SITE_BASE_URL === 'string' ? SITE_BASE_URL.replace(/\/$/, '') : '';
    const rel = getListingRelativePath(propertyId);
    return base ? `${base}${rel}` : rel;
}

/** Read listing id from `?listing=<id>`, `/listing-<id>.html`, or `#property-<id>`. */
function getListingIdFromUrl() {
    const params = new URLSearchParams(window.location.search);
    const q = params.get('listing');
    if (q != null && q !== '') {
        const id = parseInt(q, 10);
        if (!Number.isNaN(id)) return id;
    }
    const pathMatch = /\/listing-(\d+)\.html$/i.exec(window.location.pathname || '');
    if (pathMatch) return parseInt(pathMatch[1], 10);
    const hashMatch = /^#property-(\d+)$/.exec(window.location.hash || '');
    if (hashMatch) return parseInt(hashMatch[1], 10);
    return null;
}

function trackMetaPageView() {
    if (typeof fbq === 'function') {
        fbq('track', 'PageView');
    }
}

/** Meta Pixel standard events: https://www.facebook.com/business/help/402791146561655 */
function trackMetaEvent(eventName, params) {
    if (typeof fbq !== 'function' || !eventName) return;
    if (params && Object.keys(params).length) {
        fbq('track', eventName, params);
    } else {
        fbq('track', eventName);
    }
}

function toMetaIsoDate(date) {
    if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function getMetaContentParams(property) {
    const params = {
        content_type: 'product',
        content_category: 'Vacation Rental',
        currency: 'USD'
    };
    if (!property) return params;
    params.content_ids = [String(property.id)];
    params.content_name = property.title;
    const loc = String(property.location || '');
    const [city, region] = loc.split(',').map((part) => part.trim());
    if (city) params.city = city;
    if (region) params.region = region;
    params.country = 'United States';
    return params;
}

function trackMetaViewContent(property) {
    if (!property) return;
    trackMetaEvent('ViewContent', getMetaContentParams(property));
}

function trackMetaLead() {
    const params = getMetaContentParams(currentProperty);
    const pricing = currentProperty ? getSelectedStayPricing(currentProperty) : null;
    if (pricing && typeof pricing.total === 'number') {
        params.value = Number(pricing.total.toFixed(2));
        const checkIn = toMetaIsoDate(selectedStartDate);
        const checkOut = toMetaIsoDate(selectedEndDate);
        if (checkIn) params.checkin_date = checkIn;
        if (checkOut) params.checkout_date = checkOut;
    }
    trackMetaEvent('Lead', params);
}

function trackMetaContact() {
    trackMetaEvent('Contact', getMetaContentParams(currentProperty));
}

function pushListingHistoryState(propertyId) {
    // Use the clean, share-friendly path so URL bar matches canonical and
    // crawlers scraping a copy-pasted URL get the static listing-<id>.html page.
    const rel = getListingRelativePath(propertyId);
    history.pushState({ listing: propertyId }, '', rel);
}

function pushHomeHistoryState() {
    // Collapse back to "/" regardless of whether the current URL was
    // ?listing=X, /listing-X.html, or any legacy variant.
    history.pushState({ page: 'home' }, '', '/');
}

function getSiteContact() {
    if (typeof SITE_CONTACT !== 'undefined' && SITE_CONTACT) {
        return SITE_CONTACT;
    }
    return {
        email: 'floridarental2020@gmail.com',
        phoneTel: '',
        phoneDisplay: '',
        replyBlurb: 'Simone typically replies to inquiries within 2 hours. Email is the fastest way to reach us.',
        cancellationNote: 'Exact cancellation terms are confirmed with the owner when you book.'
    };
}

// Host trust badges (Phase 3 initiative #40).
// Returns only badges with `active: true`. Order is preserved from config so
// the site owner controls prominence — the first active badge is what surfaces
// in the compact hero chip; all active badges surface in the sidebar detail.
function getActiveHostTrustBadges() {
    const c = getSiteContact();
    if (!c || !Array.isArray(c.hostTrustBadges)) return [];
    return c.hostTrustBadges.filter(b => b && b.active === true);
}

/** Public profile URL(s) for Organization sameAs (footer / brand). */
const ORGANIZATION_SAME_AS = [
    'https://www.facebook.com/StayAtFlorida',
    'https://www.instagram.com/stayatflorida/',
];

function amPmToIsoTime(hourStr, minuteStr, ampm) {
    let h = parseInt(hourStr, 10);
    const mm = String(parseInt(minuteStr, 10)).padStart(2, '0');
    const ap = ampm.toUpperCase();
    if (ap === 'PM' && h < 12) h += 12;
    if (ap === 'AM' && h === 12) h = 0;
    return `${String(h).padStart(2, '0')}:${mm}:00`;
}

function extractCheckInOutFromProperty(property) {
    let checkinTime = '16:00:00';
    let checkoutTime = '10:00:00';
    for (const r of property.houseRules || []) {
        const n = (r.name || '').trim();
        const mi = /Check-in:\s*(\d{1,2}):(\d{2})\s*(AM|PM)/i.exec(n);
        const mo = /Check-out:\s*(\d{1,2}):(\d{2})\s*(AM|PM)/i.exec(n);
        if (mi) checkinTime = amPmToIsoTime(mi[1], mi[2], mi[3]);
        if (mo) checkoutTime = amPmToIsoTime(mo[1], mo[2], mo[3]);
    }
    return { checkinTime, checkoutTime };
}

const WEB3FORMS_SUBMIT_URL = 'https://api.web3forms.com/submit';

/** Web3Forms access key from config.js (injected at deploy from Actions secret). Placeholder = not wired. */
function getWeb3FormsAccessKey() {
    if (typeof WEB3FORMS_ACCESS_KEY !== 'undefined' && typeof WEB3FORMS_ACCESS_KEY === 'string') {
        const k = WEB3FORMS_ACCESS_KEY.trim();
        if (!k || k === '__WEB3FORMS_ACCESS_KEY__') return '';
        return k;
    }
    return '';
}

// Helper function to get first image from either flat array or categorized object
function getFirstImage(images) {
    if (Array.isArray(images)) {
        return images[0] || '';
    }
    if (typeof images === 'object' && images !== null) {
        const firstCategory = Object.keys(images)[0];
        return firstCategory ? (images[firstCategory][0] || '') : '';
    }
    return '';
}

// Returns the property's explicit coverImage when set, otherwise the first image
// from the gallery. Used for the property card, OG/Twitter preview, and schema
// fallback so each listing can pick its hero shot without reordering the gallery.
function getCoverImage(property) {
    if (property && typeof property.coverImage === 'string' && property.coverImage) {
        return property.coverImage;
    }
    return getFirstImage(property ? property.images : null);
}

// Helper function to get all images as flat array
function getAllImages(images) {
    if (Array.isArray(images)) {
        return images;
    }
    if (typeof images === 'object' && images !== null) {
        return Object.values(images).flat();
    }
    return [];
}

// Returns the guest-facing caption for a photo URL from property.photoCaptions.
// Falls back to an empty string when no caption is present (property has no
// caption map, or the URL is not in the map). Website gallery + lightbox render
// this caption below/beside the image when non-empty.
// Source of truth: MASTER.md §18 (per-property).
function getPhotoCaption(property, imageUrl) {
    if (!property || !property.photoCaptions || typeof property.photoCaptions !== 'object') return '';
    if (!imageUrl) return '';
    return property.photoCaptions[imageUrl] || '';
}

function getPhotoCaptionByIndex(property, index) {
    if (!property) return '';
    // Prefer the categorized-gallery flat list (with category context) if present.
    if (window.categorizedImages && window.categorizedImages[index]) {
        return getPhotoCaption(property, window.categorizedImages[index].url);
    }
    const flat = getAllImages(property.images);
    return getPhotoCaption(property, flat[index] || '');
}

function extractCity(location) {
    // Extract city name from location string (e.g., "Panama City Beach, Florida" -> "Panama City Beach")
    return location.split(',')[0].trim();
}

function extractState(location) {
    // Extract state from location string
    const parts = location.split(',');
    return parts.length > 1 ? parts[1].trim() : 'Florida';
}

function isFloridaProperty(location) {
    const state = extractState(location).toLowerCase();
    return state.includes('florida') || state.includes('fl');
}

function generatePropertySEO(property) {
    const city = extractCity(property.location);
    const state = extractState(property.location);
    const isFlorida = isFloridaProperty(property.location);
    const headline = property.listingHeadline || property.title;
    const amenitySlice = property.amenities && property.amenities.length
        ? property.amenities.slice(0, 4).map(a => a.name)
        : ['WiFi', 'full kitchen', 'beach access'];
    const amenityText = amenitySlice.join(', ');
    const areaPhrase = isFlorida
        ? (city.toLowerCase().includes('panama')
            ? 'Panama City Beach, FL vacation rental'
            : (city.toLowerCase().includes('destin') || city.toLowerCase().includes('miramar'))
                ? 'Destin area & Miramar Beach, FL'
                : `${city}, Florida vacation rental`)
        : `${city} vacation rental`;

    let title;
    if (property.metaTitle) {
        title = property.metaTitle;
    } else if (isFlorida) {
        title = `${headline} | ${city} | Book Direct | ${SEO_CONFIG.siteName}`;
    } else {
        title = `${headline} | ${city} Vacation Rental | ${SEO_CONFIG.siteName}`;
    }
    if (!property.metaTitle && title.length > 70) {
        title = `${property.title} | ${city} | ${SEO_CONFIG.siteName}`;
    }

    let description;
    if (property.metaDescription) {
        description = property.metaDescription;
    } else {
        description = `${property.bedrooms} BR, sleeps ${property.maxGuests}. ${amenityText}. Owner-direct pricing—no OTA fees. ${areaPhrase}. Book direct with ${SEO_CONFIG.siteName}.`;
        if (description.length > 168) {
            description = `${description.slice(0, 165).trim()}…`;
        }
    }

    return { title, description, city, state, isFlorida };
}

/** @param socialTitle Title for og/twitter/meta when sharing (listing-specific or site default). */
function updatePageMeta(socialTitle, description) {
    document.title = SEO_CONFIG.defaultTitle;

    const metaDesc = document.querySelector('meta[name="description"]');
    if (metaDesc) metaDesc.setAttribute('content', description);

    const ogTitle = document.querySelector('meta[property="og:title"]');
    if (ogTitle) ogTitle.setAttribute('content', socialTitle);

    const ogDesc = document.querySelector('meta[property="og:description"]');
    if (ogDesc) ogDesc.setAttribute('content', description);

    const twTitle = document.querySelector('meta[name="twitter:title"]');
    if (twTitle) twTitle.setAttribute('content', socialTitle);

    const twDesc = document.querySelector('meta[name="twitter:description"]');
    if (twDesc) twDesc.setAttribute('content', description);
}

function resetPageMeta() {
    updatePageMeta(SEO_CONFIG.defaultTitle, SEO_CONFIG.defaultDescription);
}

/** Canonical, Open Graph URL/image, and Twitter card image for home vs listing. */
function setCanonicalAndSocial(property) {
    const base = typeof SITE_BASE_URL === 'string' ? SITE_BASE_URL.replace(/\/$/, '') : '';
    const canonical = document.querySelector('link[rel="canonical"]');
    const ogUrl = document.querySelector('meta[property="og:url"]');
    const ogImage = document.querySelector('meta[property="og:image"]');
    const twImage = document.querySelector('meta[name="twitter:image"]');

    if (property) {
        const url = getListingCanonicalUrl(property.id);
        if (canonical) canonical.setAttribute('href', url);
        if (ogUrl) ogUrl.setAttribute('content', url);
        const img = absoluteUrl(`images/og/listing-${property.id}.jpg`);
        if (ogImage && img) ogImage.setAttribute('content', img);
        if (twImage && img) twImage.setAttribute('content', img);
    } else {
        const url = base ? `${base}/` : window.location.origin + window.location.pathname;
        if (canonical) canonical.setAttribute('href', url);
        if (ogUrl) ogUrl.setAttribute('content', url);
        const def = absoluteUrl(SEO_CONFIG.defaultOgImage);
        if (ogImage) ogImage.setAttribute('content', def);
        if (twImage) twImage.setAttribute('content', def);
    }
}

function getSchemaImageList(property) {
    const flat = getAllImages(property.images);
    const seen = new Set();
    const out = [];
    for (let i = 0; i < flat.length; i++) {
        const u = absoluteUrl(flat[i]);
        if (u && !seen.has(u)) {
            seen.add(u);
            out.push(u);
            if (out.length >= 12) break;
        }
    }
    if (out.length === 0) {
        const one = absoluteUrl(getCoverImage(property));
        return one ? [one] : [];
    }
    return out;
}

/** Google recommends BedDetails under containsPlace; inferred from bedroom count + guest capacity. */
function buildAccommodationBedDetails(property) {
    const n = Math.min(Math.max(0, property.bedrooms || 0), 6);
    const types = ['King', 'Queen', 'Full', 'Queen', 'Single', 'Full'];
    const beds = [];
    for (let i = 0; i < n; i++) {
        beds.push({
            '@type': 'BedDetails',
            numberOfBeds: 1,
            typeOfBed: types[Math.min(i, types.length - 1)]
        });
    }
    const cap = property.maxGuests || 0;
    if (n > 0 && cap > n * 2) {
        beds.push({
            '@type': 'BedDetails',
            numberOfBeds: 1,
            typeOfBed: 'Queen'
        });
    }
    return beds;
}

function buildVacationRentalReviews(reviews) {
    if (!reviews || !reviews.length) return [];
    // Surface up to 20 reviews in JSON-LD so Google sees the full set (aggregateRating.reviewCount still reflects reviews.length).
    return reviews.slice(0, 20).map((r) => ({
        '@type': 'Review',
        datePublished: r.date,
        reviewBody: r.comment,
        author: { '@type': 'Person', name: r.author },
        reviewRating: {
            '@type': 'Rating',
            ratingValue: r.rating,
            bestRating: 5,
            worstRating: 1
        }
    }));
}

function generatePropertySchema(property, reviews) {
    const seo = generatePropertySEO(property);
    const avgRating = reviews.length > 0
        ? (reviews.reduce((sum, r) => sum + r.rating, 0) / reviews.length).toFixed(1)
        : null;
    const base = typeof SITE_BASE_URL === 'string' ? SITE_BASE_URL.replace(/\/$/, '') : '';
    const listingUrl = getListingCanonicalUrl(property.id);
    const images = getSchemaImageList(property);
    const contact = getSiteContact();
    const amenityFeature = (property.amenities || []).map(a => ({
        "@type": "LocationFeatureSpecification",
        "name": a.name,
        "value": true
    }));
    const bedDetails = buildAccommodationBedDetails(property);
    const reviewItems = buildVacationRentalReviews(reviews);
    const { checkinTime, checkoutTime } = extractCheckInOutFromProperty(property);
    const logoUrl = base ? `${base}/favicon.svg` : undefined;

    const schema = {
        "@context": "https://schema.org",
        "@type": "VacationRental",
        "additionalType": "VacationRental",
        "identifier": listingUrl,
        "name": property.title,
        "description": seo.description,
        "url": listingUrl,
        "image": images.length ? images : undefined,
        "knowsLanguage": ["en-US"],
        "checkinTime": checkinTime,
        "checkoutTime": checkoutTime,
        "containsPlace": {
            "@type": "Accommodation",
            "additionalType": "EntirePlace",
            "occupancy": {
                "@type": "QuantitativeValue",
                "value": property.maxGuests
            },
            "numberOfBedrooms": property.bedrooms,
            "numberOfBathroomsTotal": property.bathrooms,
            "bed": bedDetails.length ? bedDetails : undefined,
            "amenityFeature": amenityFeature
        },
        "address": {
            "@type": "PostalAddress",
            "addressLocality": seo.city,
            "addressRegion": seo.state,
            "addressCountry": "US"
        },
        "geo": property.coordinates ? {
            "@type": "GeoCoordinates",
            "latitude": property.coordinates.lat,
            "longitude": property.coordinates.lng
        } : undefined,
        "priceRange": `$${property.baseNightlyRate}-$${Math.round(property.baseNightlyRate * 1.5)}`,
        "parentOrganization": base ? {
            "@type": "Organization",
            "@id": `${base}/#organization`,
            "name": SEO_CONFIG.siteName,
            "url": `${base}/`,
            "logo": { "@type": "ImageObject", "url": logoUrl }
        } : {
            "@type": "Organization",
            "name": SEO_CONFIG.siteName
        }
    };

    if (contact.phoneTel) {
        schema.telephone = contact.phoneTel;
    }

    if (avgRating && reviews.length > 0) {
        schema.aggregateRating = {
            "@type": "AggregateRating",
            "ratingValue": avgRating,
            "reviewCount": reviews.length,
            "bestRating": "5",
            "worstRating": "1"
        };
    }

    if (reviewItems.length) {
        schema.review = reviewItems;
    }

    return schema;
}

function generateListingBreadcrumbSchema(property) {
    const base = typeof SITE_BASE_URL === 'string' ? SITE_BASE_URL.replace(/\/$/, '') : '';
    const home = base ? `${base}/` : getSiteBaseHref();
    const city = extractCity(property.location);
    return {
        "@context": "https://schema.org",
        "@type": "BreadcrumbList",
        "itemListElement": [
            {
                "@type": "ListItem",
                "position": 1,
                "name": "Home",
                "item": home
            },
            {
                "@type": "ListItem",
                "position": 2,
                "name": "Florida vacation rentals",
                "item": `${home}#properties`
            },
            {
                "@type": "ListItem",
                "position": 3,
                "name": property.title,
                "item": getListingCanonicalUrl(property.id)
            }
        ]
    };
}

function generateImageAlt(property, imageIndex) {
    const city = extractCity(property.location);
    const isFlorida = isFloridaProperty(property.location);
    
    const altTexts = [
        `${isFlorida ? 'Florida vacation rental' : 'Vacation rental'} in ${city} - ${property.title} exterior view`,
        `${property.bedrooms}-bedroom ${isFlorida ? 'beachfront condo' : 'vacation home'} living area in ${city}`,
        `${isFlorida ? 'Beach vacation rental' : 'Vacation rental'} kitchen and dining area`,
        `Master bedroom in ${city} ${isFlorida ? 'Florida short term rental' : 'vacation rental'}`,
        `${isFlorida ? 'Florida condo rental' : 'Vacation property'} bathroom amenities`,
        `Ocean view from ${isFlorida ? 'Florida beachfront vacation rental' : 'vacation rental'} balcony`,
        `${isFlorida ? 'Family-friendly vacation rental Florida' : 'Vacation home'} pool area`,
        `${city} ${isFlorida ? 'weekly rental' : 'vacation rental'} outdoor space`
    ];
    
    return altTexts[imageIndex % altTexts.length];
}

// ==========================================
// Utility Functions
// ==========================================
function formatCurrency(amount) {
    return new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency: 'USD',
        minimumFractionDigits: 0,
        maximumFractionDigits: 0
    }).format(amount);
}

/** Refundable damage deposit (sidebar + copy); override per property in config. */
function getRefundableDamageDeposit(property) {
    if (!property || typeof property.refundableDamageDeposit !== 'number') return 300;
    return property.refundableDamageDeposit;
}

function formatDate(dateString) {
    const date = new Date(dateString);
    return new Intl.DateTimeFormat('en-US', {
        year: 'numeric',
        month: 'long',
        day: 'numeric'
    }).format(date);
}

function parseDate(dateString) {
    const parts = dateString.split('-');
    return new Date(parts[0], parts[1] - 1, parts[2]);
}

function dateToString(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

/** Guests may start a stay up to 12 months out. Host calendars keep 18 months of prices. */
const BOOKABLE_HORIZON_MONTHS = 12;
const PRICING_CALENDAR_MONTHS = 18;

function startOfLocalDay(date) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function addCalendarMonths(date, months) {
    const src = startOfLocalDay(date);
    const day = src.getDate();
    const cursor = new Date(src.getFullYear(), src.getMonth() + months, 1);
    const lastDay = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 0).getDate();
    cursor.setDate(Math.min(day, lastDay));
    return cursor;
}

function getBookableHorizonEnd() {
    return addCalendarMonths(new Date(), BOOKABLE_HORIZON_MONTHS);
}

function getPricingCalendarEnd() {
    return addCalendarMonths(new Date(), PRICING_CALENDAR_MONTHS);
}

function isBeyondBookableHorizon(date) {
    return startOfLocalDay(date) > getBookableHorizonEnd();
}

function calendarMonthKey(date) {
    return date.getFullYear() * 12 + date.getMonth();
}

/** True if this calendar day is strictly before today (local timezone). */
function isPastCalendarDay(date) {
    const today = startOfLocalDay(new Date());
    return startOfLocalDay(date) < today;
}

function isDateUnavailable(date, property) {
    const dateStr = dateToString(date);
    return getMergedUnavailableDates(property).includes(dateStr);
}

function getMergedUnavailableDates(property) {
    if (!property) return [];
    const manual = property.unavailableDates || [];
    const synced = syncedUnavailableByListingId[property.id];
    const fromFile = Array.isArray(synced) ? synced : [];
    return [...new Set([...manual, ...fromFile])].sort();
}

/** True if any booked night falls strictly between check-in and check-out (nights are [checkIn, checkOut)). */
function stayRangeCrossesUnavailable(checkIn, checkOut, property) {
    if (!checkIn || !checkOut || checkOut <= checkIn) return false;
    const merged = getMergedUnavailableDates(property);
    const cur = new Date(checkIn);
    const end = new Date(checkOut);
    while (cur < end) {
        if (merged.includes(dateToString(cur))) return true;
        cur.setDate(cur.getDate() + 1);
    }
    return false;
}

// Data files (availability-{id}.json, pricing-{id}.json) are served by the same origin
// as the app on both localhost (npx serve) and production (GitHub Pages). Use origin-relative
// paths — the previous `${SITE_BASE_URL}/data/...` form pointed at production from localhost,
// which either 404'd or was CORS-blocked, so the calendar silently rendered zero blocked nights.
// See MASTER §21 Internal Notes for the incident report (2026-07-02).
async function fetchAvailabilityForListing(propertyId) {
    if (Object.prototype.hasOwnProperty.call(syncedUnavailableByListingId, propertyId)) {
        return;
    }
    const url = `data/availability-${propertyId}.json`;
    let arr = [];
    try {
        const r = await fetch(url, { cache: 'no-store' });
        if (r.ok) {
            const data = await r.json();
            arr = Array.isArray(data.unavailableDates) ? data.unavailableDates.filter(Boolean) : [];
        }
    } catch {
        arr = [];
    }
    // Direct bookings (paid by card, or checkout in progress) live on the booking Worker, not in the OTA feeds.
    if (typeof dbkFetchDirectBlocks === 'function' && isDirectBookingEnabled() && isDirectBookableProperty({ id: propertyId })) {
        const direct = await dbkFetchDirectBlocks(propertyId);
        arr = Array.from(new Set([...arr, ...direct])).sort();
    }
    syncedUnavailableByListingId[propertyId] = arr;
}

async function fetchPricingForListing(propertyId) {
    if (Object.prototype.hasOwnProperty.call(syncedPricingByListingId, propertyId)) {
        return;
    }
    const url = `data/pricing-${propertyId}.json`;
    try {
        const r = await fetch(url, { cache: 'no-store' });
        if (!r.ok) {
            syncedPricingByListingId[propertyId] = {};
            return;
        }
        const data = await r.json();
        const prices = data && typeof data.prices === 'object' && data.prices !== null ? data.prices : {};
        syncedPricingByListingId[propertyId] = prices;
    } catch {
        syncedPricingByListingId[propertyId] = {};
    }
}

function getAdjustedRate(date, property) {
    const dateStr = dateToString(date);

    const pricelabsPrices = syncedPricingByListingId[property.id];
    if (pricelabsPrices && typeof pricelabsPrices[dateStr] === 'number' && Number.isFinite(pricelabsPrices[dateStr])) {
        return Math.round(pricelabsPrices[dateStr]);
    }

    let rate = property.baseNightlyRate;
    for (const adjustment of property.seasonalAdjustments) {
        if (dateStr >= adjustment.startDate && dateStr <= adjustment.endDate) {
            rate *= adjustment.adjustment;
            break;
        }
    }
    return Math.round(rate);
}

function getDaysBetweenDates(start, end) {
    const oneDay = 24 * 60 * 60 * 1000;
    return Math.round(Math.abs((end - start) / oneDay));
}

/**
 * Apply the extended-stay uplift policy. When a property carries an
 * `extendedStayUplift` config and the stay is at or above the threshold,
 * add the flat amount to the lodging total (`nightlyTotal`). Baked into
 * the price calculator's "Nightly Rate" row rather than shown as a
 * distinct line item per owner directive 2026-07-06 (afternoon pass).
 *
 * IMPORTANT: this helper must be called at every price-computation site
 * to keep the calculator, the contact-modal booking summary, and the
 * emailed request in agreement. Four sites today: `getSelectedStayPricing`,
 * the contact-modal HTML setup, the email-body setup, and
 * `renderPriceCalculator`. See `docs/listings/TW2111/MASTER.md` §21 Fee
 * Schedule and `docs/brand/BRAND_GUIDELINES.md` pricing-transparency rule.
 */
function applyExtendedStayUplift(nightlyTotal, nights, property) {
    if (typeof nightlyTotal !== 'number' || !nights || !property) return nightlyTotal;
    const cfg = property.extendedStayUplift;
    if (!cfg || typeof cfg.amount !== 'number' || typeof cfg.thresholdNights !== 'number') return nightlyTotal;
    if (nights >= cfg.thresholdNights) return nightlyTotal + cfg.amount;
    return nightlyTotal;
}

/** When check-in/out are selected, returns pricing breakdown; otherwise null. */
function getSelectedStayPricing(property) {
    if (!property || !selectedStartDate || !selectedEndDate) return null;
    const nights = getDaysBetweenDates(selectedStartDate, selectedEndDate);
    if (nights < 1) return null;
    let nightlyTotal = 0;
    let currentDate = new Date(selectedStartDate);
    const endDate = new Date(selectedEndDate);
    while (currentDate < endDate) {
        nightlyTotal += getAdjustedRate(currentDate, property);
        currentDate.setDate(currentDate.getDate() + 1);
    }
    nightlyTotal = applyExtendedStayUplift(nightlyTotal, nights, property);
    const cleaningFee = property.cleaningFee;
    const subtotal = nightlyTotal + cleaningFee;
    const tax = subtotal * property.taxRate;
    let total = subtotal + tax;
    // With online booking on, the price shown is the card price (today's price + 3%).
    if (typeof getDirectQuote === 'function' && isDirectBookingEnabled() && isDirectBookableProperty(property)) {
        const info = getDirectQuote(property);
        if (info && info.quote) total = info.quote.card.totalCents / 100;
    }
    const avgNightlyRate = Math.round(nightlyTotal / nights);
    const checkInStr = selectedStartDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const checkOutStr = selectedEndDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    return { nights, total, avgNightlyRate, checkInStr, checkOutStr };
}

let listingDetailMapInstance = null;

/** Leaflet injects <img> for tiles and default markers without alt; crawlers flag them (e.g. 2 markers on home map). */
function patchLeafletTileAlts(map) {
    if (!map || typeof map.getContainer !== 'function') return;
    const mark = () => {
        const c = map.getContainer();
        c.querySelectorAll('img.leaflet-tile').forEach((img) => {
            if (!img.getAttribute('alt')) img.setAttribute('alt', 'OpenStreetMap map tile');
        });
        c.querySelectorAll('img.leaflet-marker-icon').forEach((img) => {
            if (!img.getAttribute('alt')) img.setAttribute('alt', 'Vacation rental location on map');
        });
        c.querySelectorAll('img.leaflet-marker-shadow').forEach((img) => {
            if (!img.getAttribute('alt')) img.setAttribute('alt', 'Map marker shadow');
        });
    };
    map.on('tileload', mark);
    map.on('layeradd', mark);
    map.whenReady(() => {
        mark();
        setTimeout(mark, 0);
        setTimeout(mark, 200);
    });
}

function destroyListingDetailMap() {
    if (listingDetailMapInstance) {
        listingDetailMapInstance.remove();
        listingDetailMapInstance = null;
    }
}

function initListingDetailMap(property) {
    destroyListingDetailMap();
    const el = document.getElementById('property-detail-map');
    if (!el || !property.coordinates || typeof property.coordinates.lat !== 'number' || typeof property.coordinates.lng !== 'number' || typeof L === 'undefined') {
        return;
    }
    const map = L.map(el, { scrollWheelZoom: false });
    listingDetailMapInstance = map;
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
        maxZoom: 19
    }).addTo(map);
    patchLeafletTileAlts(map);
    const ll = [property.coordinates.lat, property.coordinates.lng];
    L.marker(ll).addTo(map).bindPopup(`<strong>${escapeHtml(property.title)}</strong><br>${escapeHtml(property.location)}`);
    map.setView(ll, 14);
    setTimeout(() => map.invalidateSize(), 100);
}

// ==========================================
// Navigation Functions
// ==========================================
function navigateHome(event, options = {}) {
    if (event) event.preventDefault();

    document.getElementById('home-page').classList.add('active');
    document.getElementById('property-detail-page').classList.remove('active');

    resetPageMeta();
    setCanonicalAndSocial(null);
    if (!options.skipHistory) {
        pushHomeHistoryState();
        trackMetaPageView();
    }

    window.scrollTo({ top: 0, behavior: 'smooth' });
    currentProperty = null;
    document.body.classList.remove('has-listing-sticky');
    destroyListingDetailMap();
    refreshHomeLocationsMapSize();
}

async function navigateToProperty(propertyId, options = {}) {
    const property = PROPERTIES.find(p => p.id === propertyId);
    if (!property) return;

    currentProperty = property;
    currentGalleryIndex = 0;
    selectedStartDate = null;
    selectedEndDate = null;

    await Promise.all([
        fetchAvailabilityForListing(property.id),
        fetchPricingForListing(property.id)
    ]);

    const seo = generatePropertySEO(property);
    updatePageMeta(seo.title, seo.description);
    setCanonicalAndSocial(property);
    if (!options.skipHistory) {
        pushListingHistoryState(propertyId);
        trackMetaPageView();
    }
    trackMetaViewContent(property);

    document.getElementById('home-page').classList.remove('active');
    document.getElementById('property-detail-page').classList.add('active');

    renderPropertyDetail(property);

    const scrollToCalendar = options.scrollToCalendar === true;
    const scrollToSectionId = typeof options.scrollToSectionId === 'string' && options.scrollToSectionId
        ? options.scrollToSectionId
        : (scrollToCalendar ? 'property-availability' : null);
    if (scrollToSectionId) {
        requestAnimationFrame(() => {
            setTimeout(() => {
                const target = document.getElementById(scrollToSectionId);
                if (target) {
                    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }
            }, 50);
        });
    } else {
        window.scrollTo({ top: 0, behavior: 'smooth' });
    }
}

function scrollToSection(event, sectionId) {
    if (event) event.preventDefault();
    
    const section = document.getElementById(sectionId);
    const detailPage = document.getElementById('property-detail-page');
    const onPropertyListing = detailPage && detailPage.classList.contains('active');
    // #properties and #contact live inside #home-page, which is hidden on listing pages — go home first.
    const homeOnlyIds = ['properties', 'contact'];
    const needsHomeFirst = section && homeOnlyIds.includes(sectionId) && onPropertyListing;
    
    if (needsHomeFirst) {
        navigateHome(null);
        setTimeout(() => {
            const el = document.getElementById(sectionId);
            if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 80);
        return;
    }
    
    if (section) {
        section.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
}

function toggleDescription(button) {
    const section = button.closest('.section-content');
    if (!section) return;
    // Prefer the sibling `.description-full` immediately after the button
    // (reviews-expand-btn pattern where the panel and the button are sibling
    // children of the review section). Fall back to the closest ancestor
    // section-content's `.description-full` for the original description toggle.
    const fullContent = button.previousElementSibling && button.previousElementSibling.classList
        && button.previousElementSibling.classList.contains('description-full')
        ? button.previousElementSibling
        : section.querySelector('.description-full');
    const textSpan = button.querySelector('.read-more-text');
    if (!fullContent || !textSpan) return;
    const isExpanded = fullContent.style.display !== 'none';
    const labelMore = button.getAttribute('data-read-more');
    const labelLess = button.getAttribute('data-show-less');

    if (isExpanded) {
        fullContent.style.display = 'none';
        textSpan.textContent = labelMore != null ? labelMore : 'Read more';
        button.classList.remove('expanded');
        if (button.hasAttribute('aria-expanded')) button.setAttribute('aria-expanded', 'false');
    } else {
        fullContent.style.display = 'block';
        textSpan.textContent = labelLess != null ? labelLess : 'Show less';
        button.classList.add('expanded');
        if (button.hasAttribute('aria-expanded')) button.setAttribute('aria-expanded', 'true');
    }
}

function escapeHtml(str) {
    if (str == null) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function closeContactModalThenScrollToProperties() {
    closeContactModal();
    requestAnimationFrame(() => {
        const detail = document.getElementById('property-detail-page');
        if (detail && detail.classList.contains('active')) {
            navigateHome(null);
            setTimeout(() => {
                const el = document.getElementById('properties');
                if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }, 80);
        } else {
            const el = document.getElementById('properties');
            if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
    });
}

function closeContactModalThenScrollToCalendar() {
    closeContactModal();
    requestAnimationFrame(() => {
        scrollToPropertyCalendar();
    });
}

function scrollToPropertyCalendar(event) {
    if (event && typeof event.preventDefault === 'function') {
        event.preventDefault();
    }
    const el = document.getElementById('property-availability');
    if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
}

function showContactModal() {
    // Online booking (Stripe / transfer request) replaces the email-to-reserve form when dates are chosen.
    if (typeof isDirectBookingEnabled === 'function' && isDirectBookingEnabled() &&
        currentProperty && isDirectBookableProperty(currentProperty) && selectedStartDate && selectedEndDate) {
        if (showDirectBookingModal()) return;
    }
    // Get booking details if dates are selected
    let bookingDetails = '';
    let subjectLine = 'Booking Inquiry';
    
    if (selectedStartDate && selectedEndDate && currentProperty) {
        const checkIn = selectedStartDate.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
        const checkOut = selectedEndDate.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
        const nights = getDaysBetweenDates(selectedStartDate, selectedEndDate);
        
        // Calculate total
        let nightlyTotal = 0;
        let currentDate = new Date(selectedStartDate);
        const endDate = new Date(selectedEndDate);
        while (currentDate < endDate) {
            nightlyTotal += getAdjustedRate(currentDate, currentProperty);
            currentDate.setDate(currentDate.getDate() + 1);
        }
        nightlyTotal = applyExtendedStayUplift(nightlyTotal, nights, currentProperty);
        const cleaningFee = currentProperty.cleaningFee;
        const subtotal = nightlyTotal + cleaningFee;
        const tax = subtotal * currentProperty.taxRate;
        const total = subtotal + tax;
        const damageDeposit = getRefundableDamageDeposit(currentProperty);
        const depositRow = damageDeposit > 0
            ? `<div class="booking-summary-row booking-summary-deposit">
                    <span>Refundable Damage Deposit:</span>
                    <span>${formatCurrency(damageDeposit)}</span>
                </div>`
            : '';
        
        bookingDetails = `
            <div class="booking-summary">
                <h4>Booking Request</h4>
                <div class="booking-summary-row">
                    <span>Property:</span>
                    <span>${escapeHtml(currentProperty.title)}</span>
                </div>
                <div class="booking-summary-row">
                    <span>Check-in:</span>
                    <span>${checkIn}</span>
                </div>
                <div class="booking-summary-row">
                    <span>Check-out:</span>
                    <span>${checkOut}</span>
                </div>
                <div class="booking-summary-row">
                    <span>Nights:</span>
                    <span>${nights}</span>
                </div>
                <div class="booking-summary-row total">
                    <span>Estimated Total:</span>
                    <span>${formatCurrency(total)}</span>
                </div>
                ${depositRow}
            </div>
        `;
        subjectLine = `Booking Inquiry: ${currentProperty.title} - ${checkIn} to ${checkOut}`;
    }
    
    const contact = getSiteContact();
    const formKey = getWeb3FormsAccessKey();
    const formConfigWarning = formKey
        ? ''
        : `<p class="form-config-warning" role="alert">Contact form is not connected yet. For the live site, add repository secret <code>WEB3FORMS_ACCESS_KEY</code> (see <code>SECURITY.md</code>). For local testing, put your key in <code>config.js</code> (free at <a href="https://web3forms.com" target="_blank" rel="noopener noreferrer">web3forms.com</a>). Until then, submissions cannot be sent from this page.</p>`;
    const primaryCta = (selectedStartDate && selectedEndDate && currentProperty)
        ? 'Email to Reserve These Dates'
        : 'Email the Owner';

    const onListing = !!currentProperty;
    const hasDates = !!(selectedStartDate && selectedEndDate && currentProperty);
    let dateTipHtml = '';
    if (!onListing) {
        dateTipHtml = `
            <div class="contact-modal-tip" role="region" aria-label="Book with dates">
                <p class="contact-modal-tip-text">To see pricing for specific nights, open a rental below and choose your check-in and check-out on the calendar—then email us from there. You can still send a general question here.</p>
                <button type="button" class="btn btn-primary contact-modal-tip-btn" onclick="closeContactModalThenScrollToProperties()">Browse vacation rentals</button>
            </div>`;
    } else if (!hasDates) {
        dateTipHtml = `
            <div class="contact-modal-tip contact-modal-tip--listing" role="region" aria-label="Select stay dates">
                <p class="contact-modal-tip-text">Select your <strong>check-in</strong> and <strong>check-out</strong> on this page&rsquo;s calendar so your email can include your stay and estimated total.</p>
                <button type="button" class="btn btn-primary contact-modal-tip-btn" onclick="closeContactModalThenScrollToCalendar()">Select dates</button>
            </div>`;
    }

    lastFocusedBeforeModal = document.activeElement;
    const modal = document.createElement('div');
    modal.className = 'contact-modal-overlay';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'contact-modal-title');
    modal.innerHTML = `
        <div class="contact-modal contact-form-modal">
            <button class="contact-modal-close" type="button" aria-label="Close contact form" onclick="closeContactModal()">&times;</button>
            <h3 id="contact-modal-title">Contact the Owner to Book</h3>
            ${dateTipHtml}
            ${formConfigWarning}
            ${bookingDetails}
            <form id="contact-form" onsubmit="submitContactForm(event)">
                <input type="hidden" id="form-subject" value="${escapeHtml(subjectLine)}">
                <div class="form-group">
                    <label for="user-email">Your Email <span class="required">*</span></label>
                    <input type="email" id="user-email" name="email" required placeholder="your@email.com">
                    <span class="error-message" id="email-error"></span>
                </div>
                <div class="form-group">
                    <label for="user-message">Your Message</label>
                    <textarea id="user-message" name="message" rows="3" placeholder="Tell us about your trip, how many guests you're bringing, and any questions or special requests..."></textarea>
                </div>
                <p class="form-submit-status" id="form-submit-status" role="status" aria-live="polite"></p>
                <button type="submit" class="btn btn-primary btn-contact-submit" style="width: 100%;">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width: 18px; height: 18px; margin-right: 0.5rem;">
                        <path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"></path>
                        <polyline points="22,6 12,13 2,6"></polyline>
                    </svg>
                    ${primaryCta}
                </button>
            </form>
            <p style="font-size: 0.75rem; color: var(--text-secondary); margin-top: 1rem; text-align: center;">${escapeHtml(contact.replyBlurb)}</p>
        </div>
    `;
    modal.onclick = function(e) {
        if (e.target === modal) closeContactModal();
    };
    document.body.appendChild(modal);
    document.body.style.overflow = 'hidden';
    
    // Focus on email field
    setTimeout(() => document.getElementById('user-email').focus(), 100);
}

async function submitContactForm(event) {
    event.preventDefault();
    
    const emailInput = document.getElementById('user-email');
    const messageInput = document.getElementById('user-message');
    const subjectInput = document.getElementById('form-subject');
    const emailError = document.getElementById('email-error');
    const statusEl = document.getElementById('form-submit-status');
    const submitBtn = event.target.querySelector('.btn-contact-submit');
    
    // Validate email
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(emailInput.value)) {
        emailError.textContent = 'Please enter a valid email address';
        emailInput.classList.add('invalid');
        emailInput.focus();
        return;
    }
    emailError.textContent = '';
    emailInput.classList.remove('invalid');
    if (statusEl) statusEl.textContent = '';
    
    const accessKey = getWeb3FormsAccessKey();
    const ownerEmail = getSiteContact().email;
    if (!accessKey) {
        if (statusEl) {
            statusEl.className = 'form-submit-status';
            statusEl.textContent = `Configure WEB3FORMS_ACCESS_KEY (Actions secret for deploy, or config.js locally). For now, email ${ownerEmail} directly.`;
        }
        return;
    }
    
    // Build message body (plain text delivered to your inbox)
    let body = '';
    
    if (selectedStartDate && selectedEndDate && currentProperty) {
        const checkIn = selectedStartDate.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
        const checkOut = selectedEndDate.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
        const nights = getDaysBetweenDates(selectedStartDate, selectedEndDate);
        
        let nightlyTotal = 0;
        let currentDate = new Date(selectedStartDate);
        const endDate = new Date(selectedEndDate);
        while (currentDate < endDate) {
            nightlyTotal += getAdjustedRate(currentDate, currentProperty);
            currentDate.setDate(currentDate.getDate() + 1);
        }
        nightlyTotal = applyExtendedStayUplift(nightlyTotal, nights, currentProperty);
        const cleaningFee = currentProperty.cleaningFee;
        const subtotal = nightlyTotal + cleaningFee;
        const tax = subtotal * currentProperty.taxRate;
        const total = subtotal + tax;
        const damageDeposit = getRefundableDamageDeposit(currentProperty);
        
        body += `BOOKING REQUEST\n`;
        body += `================\n`;
        body += `Property: ${currentProperty.title}\n`;
        body += `Check-in: ${checkIn}\n`;
        body += `Check-out: ${checkOut}\n`;
        body += `Nights: ${nights}\n`;
        body += `Estimated Total: $${total.toFixed(2)}\n`;
        if (damageDeposit > 0) {
            body += `Refundable damage deposit: ${formatCurrency(damageDeposit)}\n`;
        }
        body += `\n`;
    }
    
    body += `CONTACT INFORMATION\n`;
    body += `================\n`;
    body += `Email: ${emailInput.value}\n`;

    if (messageInput.value) {
        body += `\nMESSAGE\n`;
        body += `================\n`;
        body += messageInput.value;
    }
    
    const subject = subjectInput ? subjectInput.value : 'Booking Inquiry';
    const originalBtnHtml = submitBtn ? submitBtn.innerHTML : '';
    let submissionSucceeded = false;
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.innerHTML = 'Sending…';
    }
    
    try {
        const res = await fetch(WEB3FORMS_SUBMIT_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json'
            },
            body: JSON.stringify({
                access_key: accessKey,
                subject: subject,
                name: emailInput.value.split('@')[0] || 'Guest',
                email: emailInput.value,
                message: body
            })
        });
        let data = {};
        try {
            data = await res.json();
        } catch (e) {
            /* non-JSON response */
        }
        
        const ok = res.ok && data && (data.success === true || data.success === 'true');
        if (ok) {
            submissionSucceeded = true;
            trackMetaLead();
            const c = getSiteContact();
            if (statusEl) {
                statusEl.className = 'form-submit-status form-submit-status--success';
                statusEl.textContent = `Thanks! Your message was sent. ${c.replyBlurb}`;
                statusEl.setAttribute('tabindex', '-1');
                statusEl.focus();
            }
            if (emailInput) emailInput.disabled = true;
            if (messageInput) messageInput.disabled = true;
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.type = 'button';
                submitBtn.innerHTML = 'Close';
                submitBtn.style.width = '100%';
                submitBtn.onclick = function (e) {
                    e.preventDefault();
                    closeContactModal();
                };
            }
            return;
        }
        
        const errMsg = (data && (data.error || data.message)) ? String(data.error || data.message) : `Could not send (HTTP ${res.status}).`;
        if (statusEl) {
            statusEl.className = 'form-submit-status';
            statusEl.textContent = `${errMsg} You can also email ${ownerEmail}.`;
        }
    } catch (e) {
        if (statusEl) {
            statusEl.className = 'form-submit-status';
            statusEl.textContent = `Network error. Try again or email ${ownerEmail}.`;
        }
    } finally {
        if (!submissionSucceeded && submitBtn) {
            submitBtn.disabled = false;
            submitBtn.innerHTML = originalBtnHtml;
        }
    }
}

let lastFocusedBeforeModal = null;

function closeContactModal() {
    const modal = document.querySelector('.contact-modal-overlay');
    if (modal) {
        modal.remove();
        document.body.style.overflow = '';
    }
    if (lastFocusedBeforeModal && typeof lastFocusedBeforeModal.focus === 'function') {
        try { lastFocusedBeforeModal.focus(); } catch (e) { /* element may be gone */ }
    }
    lastFocusedBeforeModal = null;
}

function toggleMobileMenu(btn) {
    const navLinks = document.getElementById('primary-nav') || document.querySelector('.nav-links');
    if (!navLinks) return;
    const isOpen = navLinks.classList.toggle('active');
    const button = btn || document.querySelector('.mobile-menu-btn');
    if (button) button.setAttribute('aria-expanded', String(isOpen));
}

function closeMobileMenu() {
    const navLinks = document.getElementById('primary-nav') || document.querySelector('.nav-links');
    if (navLinks && navLinks.classList.contains('active')) {
        navLinks.classList.remove('active');
        const button = document.querySelector('.mobile-menu-btn');
        if (button) button.setAttribute('aria-expanded', 'false');
    }
}

/** Keeps Tab focus cycling inside the active modal/dialog for keyboard users. */
function trapFocusWithin(container, event) {
    if (!container) return;
    const focusable = container.querySelectorAll(
        'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
    );
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
    } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
    }
}

// ==========================================
// Property Card Rendering
// ==========================================
function createPropertyCard(property, isFeatured = false) {
    const card = document.createElement('div');
    card.className = isFeatured ? 'property-card featured' : 'property-card';
    card.addEventListener('click', (e) => {
        const fromAvailButton = e.target.closest('button.property-card-cta');
        navigateToProperty(property.id, { scrollToCalendar: !!fromAvailButton });
    });
    
    const city = extractCity(property.location);
    const isFlorida = isFloridaProperty(property.location);
    const altText = isFlorida 
        ? `${property.bedrooms}-bedroom Florida vacation rental in ${city} - beachfront condo sleeps ${property.maxGuests}`
        : `${property.bedrooms}-bedroom vacation rental in ${city} - sleeps ${property.maxGuests} guests`;
    
    // Prefer the listing's explicit coverImage; fall back to the first gallery photo.
    const firstImage = getCoverImage(property);
    
    const subtitleHtml = property.cardSubtitle
        ? `<p class="property-card-subtitle">${escapeHtml(property.cardSubtitle)}</p>`
        : '';
    const shortDescHtml = property.cardShortDescription
        ? `<p class="property-card-blurb">${escapeHtml(property.cardShortDescription)}</p>`
        : '';

    card.innerHTML = `
        <div class="property-card-image">
            <img src="${escapeHtml(firstImage)}" alt="${escapeHtml(altText)}" loading="lazy">
            ${property.featured ? '<div class="property-card-badge">Featured Florida Rental</div>' : ''}
        </div>
        <div class="property-card-content">
            <div class="property-card-header">
                <h3 class="property-card-title"><a class="property-card-title-link" href="${getListingRelativePath(property.id)}" onclick="event.preventDefault(); event.stopPropagation(); navigateToProperty(${property.id});">${escapeHtml(property.title)}</a></h3>
                ${subtitleHtml}
                <div class="property-card-location">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                        <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path>
                        <circle cx="12" cy="10" r="3"></circle>
                    </svg>
                    <span>${escapeHtml(property.location)}</span>
                </div>
                <p class="property-card-sleep-line">Sleeps ${property.maxGuests} · ${property.bedrooms} BR</p>
                ${shortDescHtml}
            </div>
            <div class="property-card-details">
                <div class="property-detail-item">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor">
                        <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path>
                        <circle cx="9" cy="7" r="4"></circle>
                        <path d="M23 21v-2a4 4 0 0 0-3-3.87"></path>
                        <path d="M16 3.13a4 4 0 0 1 0 7.75"></path>
                    </svg>
                    <span>${property.maxGuests} guests</span>
                </div>
                <div class="property-detail-item">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor">
                        <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path>
                        <polyline points="9 22 9 12 15 12 15 22"></polyline>
                    </svg>
                    <span>${property.bedrooms} beds</span>
                </div>
                <div class="property-detail-item">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor">
                        <path d="M9 6h6M12 3v3M8 8.01V8m4 .01V8m4 .01V8M4.5 22h15M4 13H2m20 0h-2M6 13v9m4-9v9m4-9v9m4-9v9M1 17h22M1 21h22"></path>
                        <path d="M4.5 22V13h15v9"></path>
                    </svg>
                    <span>${property.bathrooms} baths</span>
                </div>
            </div>
            <div class="property-card-footer">
                <button type="button" class="btn btn-primary property-card-cta">View Property</button>
            </div>
        </div>
    `;
    
    return card;
}

function renderPropertyListings() {
    const gridContainer = document.getElementById('property-grid');
    
    // Render all properties
    gridContainer.innerHTML = '';
    PROPERTIES.forEach(property => {
        gridContainer.appendChild(createPropertyCard(property));
    });
}

// ==========================================
// Hero Carousel
// ==========================================
let heroCarouselIndex = 0;
let heroCarouselInterval = null;

function renderHeroCarousel(property) {
    const hasCategories = property.images && typeof property.images === 'object' && !Array.isArray(property.images);

    let carouselImages = [];

    if (hasCategories) {
        Object.keys(property.images).forEach(category => {
            property.images[category].forEach(url => {
                carouselImages.push({ url: url });
            });
        });
    } else if (Array.isArray(property.images)) {
        carouselImages = property.images.map(url => ({ url: url }));
    }

    if (carouselImages.length === 0) return '';

    // Deterministic hero order: when a property defines heroPhotoOrder (see MASTER §18),
    // those files load first, in order. Any remaining images follow in their natural
    // gallery order. This replaces the previous random Fisher-Yates shuffle so the
    // first-impression photo (view → lifestyle) is stable, not roulette.
    if (Array.isArray(property.heroPhotoOrder) && property.heroPhotoOrder.length > 0) {
        const priority = property.heroPhotoOrder.slice();
        const seen = new Set();
        const ordered = [];
        priority.forEach(url => {
            const hit = carouselImages.find(img => img.url === url);
            if (hit && !seen.has(hit.url)) {
                ordered.push(hit);
                seen.add(hit.url);
            }
        });
        carouselImages.forEach(img => {
            if (!seen.has(img.url)) {
                ordered.push(img);
                seen.add(img.url);
            }
        });
        carouselImages = ordered;
    }

    window.heroCarouselImages = carouselImages;
    
    return `
        <div class="hero-carousel">
            <button class="hero-carousel-btn hero-prev" onclick="heroCarouselPrev()" aria-label="Previous slide">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <polyline points="15 18 9 12 15 6"></polyline>
                </svg>
            </button>
            <div class="hero-carousel-track-wrapper">
                <div class="hero-carousel-track" id="hero-carousel-track">
                    ${carouselImages.map((img, idx) => `
                        <div class="hero-slide" data-index="${idx}">
                            <img src="${img.url}" alt="${escapeHtml(property.title)} — photo ${idx + 1}">
                        </div>
                    `).join('')}
                </div>
            </div>
            <button class="hero-carousel-btn hero-next" onclick="heroCarouselNext()" aria-label="Next slide">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <polyline points="9 18 15 12 9 6"></polyline>
                </svg>
            </button>
        </div>
    `;
}

function initHeroCarousel() {
    heroCarouselIndex = 0;
    updateCarouselPosition();
    startHeroCarouselAutoplay();

    // Pause on hover / focus so guests can absorb a photo.
    // Slot in listeners on the carousel wrapper; safe to re-attach on each render
    // because the previous elements are gone.
    const wrap = document.querySelector('.hero-carousel');
    if (wrap && !wrap.dataset.pauseWired) {
        wrap.addEventListener('mouseenter', stopHeroCarouselAutoplay);
        wrap.addEventListener('mouseleave', startHeroCarouselAutoplay);
        wrap.addEventListener('focusin', stopHeroCarouselAutoplay);
        wrap.addEventListener('focusout', startHeroCarouselAutoplay);
        wrap.dataset.pauseWired = 'true';
    }
}

function startHeroCarouselAutoplay() {
    if (heroCarouselInterval) clearInterval(heroCarouselInterval);
    heroCarouselInterval = setInterval(() => heroCarouselNext(), 5000); // 5s per slide
}

function stopHeroCarouselAutoplay() {
    if (heroCarouselInterval) {
        clearInterval(heroCarouselInterval);
        heroCarouselInterval = null;
    }
}

function updateCarouselPosition() {
    const track = document.getElementById('hero-carousel-track');
    if (!track) return;
    
    const slideWidth = track.querySelector('.hero-slide')?.offsetWidth || 0;
    const gap = 10; // Gap between slides
    track.style.transform = `translateX(-${heroCarouselIndex * (slideWidth + gap)}px)`;
}

function heroCarouselNext() {
    const totalImages = window.heroCarouselImages?.length || 0;
    const maxIndex = Math.max(0, totalImages - 5); // Stop when last 5 images are visible
    
    heroCarouselIndex++;
    if (heroCarouselIndex > maxIndex) heroCarouselIndex = 0;
    
    updateCarouselPosition();
    startHeroCarouselAutoplay();
}

function heroCarouselPrev() {
    const totalImages = window.heroCarouselImages?.length || 0;
    const maxIndex = Math.max(0, totalImages - 5);

    heroCarouselIndex--;
    if (heroCarouselIndex < 0) heroCarouselIndex = maxIndex;

    updateCarouselPosition();
    startHeroCarouselAutoplay();
}

// ==========================================
// Listing page: sub-nav, trust sidebar
// ==========================================
function renderListingSubNav(hasReviews, hasLocation) {
    return `
        <nav class="listing-subnav container" aria-label="Listing sections">
            <a href="#property-photos">Photos</a>
            <a href="#property-stay-details">Stay Details</a>
            <a href="#property-availability">Availability</a>
            ${hasReviews ? '<a href="#property-reviews">Reviews</a>' : ''}
            ${hasLocation ? '<a href="#property-location">Location</a>' : ''}
        </nav>
    `;
}

function renderListingRibbon(property, avgRating, reviewCount) {
    const ratingHtml = reviewCount > 0 && avgRating > 0
        ? `<span class="listing-ribbon-rating" title="${reviewCount} reviews"><span class="listing-ribbon-star" aria-hidden="true">★</span> ${avgRating} <span class="listing-ribbon-review-count">(${reviewCount})</span></span>`
        : '';
    return `
        <div class="listing-ribbon container" aria-label="Listing summary">
            <ul class="listing-ribbon-stats">
                <li><span class="listing-ribbon-value">${property.maxGuests}</span> <span class="listing-ribbon-label">guests</span></li>
                <li><span class="listing-ribbon-value">${property.bedrooms}</span> <span class="listing-ribbon-label">bedrooms</span></li>
                <li><span class="listing-ribbon-value">${property.bathrooms}</span> <span class="listing-ribbon-label">baths</span></li>
            </ul>
            ${ratingHtml}
        </div>
    `;
}

// Amenity group key resolver.
// 1. Explicit `group` field on the amenity record wins (TW2111 uses this — MASTER §6 categories:
//    "Inside the Condo", "Beach Convenience", "Resort Amenities", "Location & Access").
// 2. Falls back to icon/name inference for legacy properties without a `group` field (MS811, etc).
function getAmenityGroupKey(amenity) {
    if (amenity && typeof amenity.group === 'string') {
        const explicit = amenity.group.trim();
        if (explicit) return explicit;
    }
    const icon = amenity.icon || '';
    const n = (amenity.name || '').toLowerCase();
    if (icon === 'kitchen' || /kitchen|dining|coffee|dish|wine|refrigerator|grill uten|barbecue/.test(n)) return 'Kitchen & dining';
    if (['beach', 'lagoon', 'indoor-pool', 'hottub', 'spa', 'movie', 'conference', 'gym', 'arcade', 'restaurant', 'grill', 'pool'].includes(icon)
        || /pool|beach|gulf|lagoon|hot tub|fitness|golf|arcade|theater|tiki|resort|sauna|steam|outdoor grill/.test(n)) {
        return 'Resort & outdoors';
    }
    return 'General';
}

// Preferred display order for amenity groups. When a property uses explicit MASTER-§6 groups,
// this array puts them in the canonical order. Groups not in this list are appended in
// first-seen order so a new property can introduce a group without touching this file.
const AMENITY_GROUP_ORDER = [
    'Inside the Condo',
    'Beach Convenience',
    'Resort Amenities',
    'Location & Access',
    // Legacy (MS811 and older):
    'General',
    'Kitchen & dining',
    'Resort & outdoors'
];

function renderGroupedAmenities(property) {
    const groups = {};
    const seen = [];
    property.amenities.forEach(a => {
        const g = getAmenityGroupKey(a);
        if (!groups[g]) { groups[g] = []; seen.push(g); }
        groups[g].push(a.name);
    });
    // Order: canonical positions first, then any not-yet-seen keys appended in first-seen order.
    const order = AMENITY_GROUP_ORDER.filter(k => groups[k] && groups[k].length)
        .concat(seen.filter(k => !AMENITY_GROUP_ORDER.includes(k)));
    const blocks = order.map(k => `
        <div class="amenity-group">
            <h4 class="amenity-group-title">${escapeHtml(k)}</h4>
            <ul class="amenity-group-list">
                ${groups[k].map(name => `<li>${escapeHtml(name)}</li>`).join('')}
            </ul>
        </div>
    `).join('');
    return `
        <div class="amenities-grouped" id="property-amenities">
            <h3 class="stay-details-subheading">Amenities</h3>
            <div class="amenities-grouped-grid">
                ${blocks}
            </div>
        </div>
    `;
}

// A Day at Twenty First — lifestyle sequence module.
// Rendered below the hero trust chip strip, above `Stay Details`. Source: property.dayInTheLife
// (MASTER §14b canonical content). Elegant one-sentence-per-beat design. Never add CTAs, exclamation
// marks, or hype language to this module — those changes belong upstream in MASTER first.
function renderDayInTheLife(property) {
    const dil = property && property.dayInTheLife;
    if (!dil || !Array.isArray(dil.beats) || dil.beats.length === 0) return '';
    const heading = escapeHtml(dil.heading || 'A Day Here');
    const intro = dil.intro ? `<p class="day-in-the-life-intro">${escapeHtml(dil.intro)}</p>` : '';
    const beats = dil.beats.map((b, i) => {
        const title = escapeHtml(String(b && b.title || '').trim());
        const body = escapeHtml(String(b && b.body || '').trim());
        if (!title || !body) return '';
        return `
            <li class="day-in-the-life-beat">
                <span class="day-in-the-life-beat-number" aria-hidden="true">${String(i + 1).padStart(2, '0')}</span>
                <div class="day-in-the-life-beat-content">
                    <h3 class="day-in-the-life-beat-title">${title}</h3>
                    <p class="day-in-the-life-beat-body">${body}</p>
                </div>
            </li>
        `;
    }).filter(Boolean).join('');
    if (!beats) return '';
    return `
        <section class="day-in-the-life-section" id="day-in-the-life" aria-labelledby="day-in-the-life-heading">
            <div class="container">
                <h2 id="day-in-the-life-heading" class="section-title">${heading}</h2>
                ${intro}
                <ol class="day-in-the-life-list">
                    ${beats}
                </ol>
            </div>
        </section>
    `;
}

// Two-card logistics module — "Before You Arrive" (Card 1, property.beforeYouArrive / MASTER §14a)
// paired with "During Your Stay" (Card 2, property.duringYourStay / MASTER §14c). Rendered below
// the aspirational description and above the FAQ. Side-by-side on desktop, stacked on mobile.
// Split into two cards on 2026-07-02 (Final Polish pass) to improve scanability while keeping
// every existing item. Never allow either card's content to leak back into the long-form
// description body — operational details stay out of §14.
function renderStayLogisticsCard(cardData, cardId, cardClassSuffix) {
    if (!cardData || !Array.isArray(cardData.items) || cardData.items.length === 0) return '';
    const heading = escapeHtml(cardData.heading || '');
    const items = cardData.items.map(it => {
        const label = escapeHtml(String(it && it.label || '').trim());
        const body = escapeHtml(String(it && it.body || '').trim());
        if (!label || !body) return '';
        // Inline text link (kept for backward compat — subtle, in-flow attribution links).
        const link = it && it.linkUrl && it.linkLabel
            ? ` <a class="stay-logistics-link" href="${escapeHtml(it.linkUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(it.linkLabel)}</a>`
            : '';
        // Distinct action button — introduced 2026-07-06 (Pricing/Logistics cleanup) so the
        // Resort Registration Fee bullet can render a `Register with the Resort` CTA rather than
        // an inline text link. Rendered on its own line below the body for tap-target clarity.
        // Any Before-You-Arrive / During-Your-Stay item can now carry a distinct action.
        const cta = it && it.ctaUrl && it.ctaLabel
            ? `
                <a class="btn btn-outline stay-logistics-cta" href="${escapeHtml(it.ctaUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(it.ctaLabel)}</a>
            `
            : '';
        return `
            <li class="stay-logistics-item">
                <span class="stay-logistics-item-label">${label}</span>
                <span class="stay-logistics-item-body">${body}${link}</span>
                ${cta}
            </li>
        `;
    }).filter(Boolean).join('');
    if (!items) return '';
    return `
        <article class="stay-logistics-card stay-logistics-card--${cardClassSuffix}" aria-labelledby="${cardId}-heading">
            <h3 id="${cardId}-heading" class="stay-logistics-card-heading">${heading}</h3>
            <ul class="stay-logistics-list">
                ${items}
            </ul>
        </article>
    `;
}

function renderBeforeYouArrive(property) {
    // Wrapper renders BOTH cards (Before You Arrive + During Your Stay) as a single paired module.
    // Name is preserved for backward-compat with existing callers in renderPropertyDetail.
    const bya = property && property.beforeYouArrive;
    const dus = property && property.duringYourStay;
    const beforeCard = renderStayLogisticsCard(bya, 'before-you-arrive', 'before');
    const duringCard = renderStayLogisticsCard(dus, 'during-your-stay', 'during');
    if (!beforeCard && !duringCard) return '';
    return `
        <section class="stay-logistics-section" id="stay-logistics" aria-label="Practical details for your stay">
            <div class="container">
                <div class="stay-logistics-grid">
                    ${beforeCard}
                    ${duringCard}
                </div>
            </div>
        </section>
    `;
}

// Why Book Direct with StayAtFlorida — property-page trust panel. Placement: below Availability
// & Pricing, above Stay Details. Source: property.whyBookDirect (MASTER §14d). Distinct from the
// homepage "Why Book Direct?" 3-card block. Introduced 2026-07-02 (Final Polish pass). Muted,
// premium, no CTA. Do not vary bullet copy without owner sign-off.
function renderWhyBookDirect(property) {
    // Class prefix `property-trust-panel-*` (NOT `why-book-direct-*`) deliberately: the
    // homepage already has a `.why-book-direct-*` 3-card block with different visual design.
    // This is the property-page trust panel — a single muted list. Keeping class names
    // distinct prevents accidental style bleed between the two "Why Book Direct" surfaces.
    const wbd = property && property.whyBookDirect;
    if (!wbd || !Array.isArray(wbd.bullets) || wbd.bullets.length === 0) return '';
    const heading = escapeHtml(wbd.heading || 'Why Book Direct with StayAtFlorida');
    const lead = wbd.lead ? `<p class="property-trust-panel-lead">${escapeHtml(wbd.lead)}</p>` : '';
    const bullets = wbd.bullets.map(b => {
        const text = escapeHtml(String(b || '').trim());
        if (!text) return '';
        return `
            <li class="property-trust-panel-item">
                <svg class="property-trust-panel-check" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <polyline points="20 6 9 17 4 12"></polyline>
                </svg>
                <span class="property-trust-panel-text">${text}</span>
            </li>
        `;
    }).filter(Boolean).join('');
    if (!bullets) return '';
    return `
        <section class="property-trust-panel-section" id="property-trust-panel" aria-labelledby="property-trust-panel-heading">
            <div class="container">
                <div class="property-trust-panel">
                    <h2 id="property-trust-panel-heading" class="property-trust-panel-heading">${heading}</h2>
                    ${lead}
                    <ul class="property-trust-panel-list">
                        ${bullets}
                    </ul>
                </div>
            </div>
        </section>
    `;
}

function renderStayDetailsAtAGlance(property) {
    const picks = [];
    const want = ['wifi', 'beach', 'kitchen', 'parking', 'lagoon', 'pool'];
    const byIcon = {};
    property.amenities.forEach(a => { if (!byIcon[a.icon]) byIcon[a.icon] = a.name; });
    want.forEach(ic => {
        if (byIcon[ic]) picks.push(byIcon[ic]);
    });
    property.amenities.forEach(a => {
        if (picks.length >= 7) return;
        if (!picks.includes(a.name)) picks.push(a.name);
    });
    const bullets = picks.slice(0, 7);
    return `
        <div class="stay-at-a-glance">
            <h3 class="stay-details-subheading">At a Glance</h3>
            <ul class="stay-at-a-glance-list">
                <li>Sleeps up to <strong>${property.maxGuests}</strong> · ${property.bedrooms} bed · ${property.bathrooms} bath</li>
                ${bullets.map(b => `<li>${escapeHtml(b)}</li>`).join('')}
            </ul>
        </div>
    `;
}

function renderPropertyLocationSection(property) {
    if (!property.coordinates || typeof property.coordinates.lat !== 'number') return '';
    const mapsUrl = property.googleMapsUrl || `https://www.google.com/maps?q=${property.coordinates.lat},${property.coordinates.lng}`;
    const query = property.mapQuery ? escapeHtml(property.mapQuery) : escapeHtml(property.location);
    return `
        <section class="property-location-section" id="property-location" aria-labelledby="property-location-heading">
            <div class="container">
                <h2 id="property-location-heading" class="section-title">Location</h2>
                <p class="property-location-lead">${escapeHtml(property.location)}</p>
                <div id="property-detail-map" class="property-detail-map" role="img" aria-label="Map showing property location"></div>
                <p class="property-location-actions">
                    <a class="btn btn-secondary btn-maps" href="${mapsUrl}" target="_blank" rel="noopener noreferrer">Open in Google Maps</a>
                </p>
            </div>
        </section>
    `;
}

function scrollToPropertyPhotos() {
    const el = document.getElementById('property-photos');
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function updateListingStickyCta(property) {
    const bar = document.getElementById('listing-sticky-cta');
    const estimateEl = document.getElementById('listing-sticky-cta-estimate');
    if (!bar || !estimateEl || !property) return;
    const c = getSiteContact();
    const pricing = getSelectedStayPricing(property);
    if (pricing) {
        estimateEl.innerHTML = `
            <span class="listing-sticky-dates">${pricing.checkInStr} – ${pricing.checkOutStr}</span>
            <span class="listing-sticky-total"><span class="listing-sticky-total-label">Est. total</span> ${formatCurrency(pricing.total)}</span>
            <span class="listing-sticky-nights">${pricing.nights} ${pricing.nights === 1 ? 'night' : 'nights'}</span>
        `;
    } else {
        estimateEl.innerHTML = `
            <span class="listing-sticky-placeholder">Select dates for an estimated total</span>
        `;
    }
}

function renderKeyPolicyChips(property) {
    let labels = [];
    if (property.availabilityChips && property.availabilityChips.length) {
        labels = property.availabilityChips.slice(0, 6);
    } else {
        const rules = (property.houseRules || []).slice(0, 3);
        labels = rules.map(r => r.name);
    }
    if (!labels.length) return '';
    return `
        <div class="key-policy-chips" aria-label="Key property details">
            ${labels.map(text => `<span class="policy-chip">${escapeHtml(text)}</span>`).join('')}
        </div>
    `;
}

function renderListingTrustSidebar(property) {
    const c = getSiteContact();
    const emailHtml = `<p class="listing-trust-line"><span class="listing-trust-label">Email</span> <a class="listing-trust-email" href="mailto:${encodeURIComponent(c.email)}">${escapeHtml(c.email)}</a></p>`;
    const reply = `<p class="listing-reply-note">${escapeHtml(c.replyBlurb)}</p>`;
    // Host trust badges block (Phase 3 initiative #40). Rendered beneath the
    // reply promise so the sidebar reads:
    //   1) how to reach us (email)
    //   2) how fast we reply
    //   3) who's hosting (verified OTA badges)
    // Ordering matches how a booker mentally validates a direct-site host.
    const badges = getActiveHostTrustBadges();
    let hostTrust = '';
    if (badges.length > 0) {
        const items = badges.map(b => {
            const label = escapeHtml(b.label);
            const secondary = b.secondary ? ` <span class="listing-host-trust-secondary">${escapeHtml(b.secondary)}</span>` : '';
            return `<li class="listing-host-trust-item"><span class="listing-host-trust-mark" aria-hidden="true">◆</span> <span class="listing-host-trust-label">${label}</span>${secondary}</li>`;
        }).join('');
        hostTrust = `
            <div class="listing-host-trust" aria-label="Verified host status">
                <p class="listing-host-trust-heading">Verified host</p>
                <ul class="listing-host-trust-list">${items}</ul>
            </div>
        `;
    }
    return `<div class="listing-sidebar-trust">${emailHtml}${reply}${hostTrust}</div>`;
}

// Trust chip strip beneath the hero CTAs.
// Renders rating (if any), Superhost badge (if any), sleeps count, response-time
// promise, and cancellation shorthand.
// Kept short so it fits under two buttons on mobile without pushing the CTAs below the fold.
// Chip order is deliberate: rating first (strongest single trust signal), then
// Superhost (second-strongest — external verification), then property specifics
// (sleeps), then service promises (reply + refund). If the strip wraps to two
// lines on mobile, the top-row chips are the ones we care most about.
function renderListingHeroTrustStrip(property, avgRating, reviewCount) {
    const chips = [];
    if (reviewCount > 0 && avgRating > 0) {
        chips.push(`<span class="hero-trust-chip"><span class="hero-trust-chip-star" aria-hidden="true">★</span> ${escapeHtml(String(avgRating))} <span class="hero-trust-chip-muted">(${reviewCount} reviews)</span></span>`);
    }
    // Airbnb Superhost chip (Phase 3 initiative #40). Rendered right after the
    // aggregate rating so the two strongest trust signals sit together at the
    // start of the strip. Attribution ("Airbnb Superhost") is mandatory — the
    // badge means nothing without naming the platform that awards it.
    // BRAND_GUIDELINES.md § "Host trust badges" spells out the honesty rules.
    const superhostBadge = getActiveHostTrustBadges().find(b => b.id === 'airbnb-superhost');
    if (superhostBadge) {
        const tooltipParts = [superhostBadge.label];
        if (superhostBadge.secondary) tooltipParts.push(superhostBadge.secondary);
        const tooltip = tooltipParts.join(' · ');
        chips.push(`<span class="hero-trust-chip hero-trust-chip--superhost" title="${escapeHtml(tooltip)}" aria-label="${escapeHtml(tooltip + ' — verified')}"><span class="hero-trust-chip-superhost-mark" aria-hidden="true">◆</span> ${escapeHtml(superhostBadge.label)}</span>`);
    }
    if (property && property.maxGuests) {
        chips.push(`<span class="hero-trust-chip">Sleeps up to ${property.maxGuests}</span>`);
    }
    chips.push(`<span class="hero-trust-chip">Simone replies within 2 hours</span>`);
    chips.push(`<span class="hero-trust-chip">Full refund 46+ days out</span>`);
    return `<div class="listing-hero-trust-strip" role="list" aria-label="Booking trust signals">${chips.join('')}</div>`;
}

// FAQ accordion. Data lives on the property record as `property.faqs = [{q, a}, ...]`.
// The visible HTML here is the source of truth for the FAQPage JSON-LD emitted by
// scripts/generate-listing-schema.cjs — keep them in sync via MASTER-first workflow.
function renderPropertyFAQ(property) {
    if (!property || !Array.isArray(property.faqs) || property.faqs.length === 0) return '';
    const items = property.faqs.map((faq, idx) => {
        const q = escapeHtml(String(faq && faq.q || '').trim());
        const a = escapeHtml(String(faq && faq.a || '').trim());
        if (!q || !a) return '';
        return `
            <details class="property-faq-item" ${idx === 0 ? 'open' : ''}>
                <summary class="property-faq-question"><span>${q}</span><span class="property-faq-chevron" aria-hidden="true">+</span></summary>
                <div class="property-faq-answer"><p>${a}</p></div>
            </details>
        `;
    }).filter(Boolean).join('');
    if (!items) return '';
    return `
        <section class="property-faq-section" id="property-faq" aria-labelledby="property-faq-heading">
            <div class="container">
                <h2 id="property-faq-heading" class="section-title">Common Questions</h2>
                <p class="section-description">Answers to the questions we hear most — direct from the owner.</p>
                <div class="property-faq-list">
                    ${items}
                </div>
            </div>
        </section>
    `;
}

// ==========================================
// Property Detail Page Rendering
// ==========================================
function renderPropertyDetail(property) {
    const container = document.getElementById('property-detail-page');
    destroyListingDetailMap();
    const reviews = REVIEWS[property.id] || [];
    const avgRating = reviews.length > 0 
        ? (reviews.reduce((sum, r) => sum + r.rating, 0) / reviews.length).toFixed(1)
        : 0;
    
    const seo = generatePropertySEO(property);
    const city = seo.city;
    const isFlorida = seo.isFlorida;
    const hasLocation = !!(property.coordinates && typeof property.coordinates.lat === 'number');
    
    // Listing JSON-LD is pre-rendered into <head> at deploy by scripts/generate-listing-schema.cjs,
    // so we intentionally do NOT inject more ld+json here. Avoids "Multiple VacationRental"/"Multiple ItemList"
    // errors in Google Rich Results when navigating client-side.

    const displayTitle = property.listingHeadline || property.title;
    const displaySubtitle = property.listingBrandSubtitle || property.listingTagline || (isFlorida
        ? `${city}, Florida`
        : `Vacation rental in ${city}`);
    const displayTagline = property.listingBrandSubtitle && property.listingTagline
        ? property.listingTagline
        : '';
    const displayHeroCopy = property.listingHeroCopy || '';
    const homeHref = escapeHtml(getSiteBaseHref());
    const propsHref = `${escapeHtml(getSiteBaseHref().replace(/\/$/, ''))}#properties`;

    container.innerHTML = `
        <div class="property-detail">
            <div class="container listing-breadcrumb-wrap">
                <nav class="listing-breadcrumb" aria-label="Breadcrumb">
                    <ol class="listing-breadcrumb-list">
                        <li><a href="${homeHref}">Home</a></li>
                        <li><a href="${propsHref}">Florida rentals</a></li>
                        <li aria-current="page">${escapeHtml(city)}</li>
                    </ol>
                </nav>
            </div>
            ${renderHeroCarousel(property)}
            
            <div class="container">
                <div class="property-detail-header">
                    <h1 class="property-detail-title">${escapeHtml(displayTitle)}</h1>
                    <p class="property-detail-subtitle">${escapeHtml(displaySubtitle)}</p>
                    ${displayTagline ? `<p class="property-detail-tagline">${escapeHtml(displayTagline)}</p>` : ''}
                    <div class="property-detail-location">
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                            <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path>
                            <circle cx="12" cy="10" r="3"></circle>
                        </svg>
                        <span>${escapeHtml(property.location)}</span>
                    </div>
                    ${displayHeroCopy ? `<p class="property-detail-hero-copy">${escapeHtml(displayHeroCopy)}</p>` : ''}
                    <div class="property-detail-hero-cta">
                        <a class="btn btn-primary" href="#property-availability" onclick="scrollToPropertyCalendar(event)">Check Availability</a>
                        <button type="button" class="btn btn-secondary" onclick="scrollToPropertyPhotos()">View Photos</button>
                    </div>
                    ${renderListingHeroTrustStrip(property, avgRating, reviews.length)}
                </div>
            </div>
            
            ${renderDayInTheLife(property)}
            ${renderListingRibbon(property, avgRating, reviews.length)}
            
            <div class="gallery-section" id="property-photos">
                <div class="container">
                    <div class="gallery-section-toolbar">
                        <button type="button" class="btn btn-gallery-view-all" onclick="scrollToPropertyPhotos(); openLightbox(0);">
                            View all photos
                        </button>
                    </div>
                    ${renderGallery(property)}
                </div>
            </div>
            
            ${renderListingSubNav(reviews.length > 0, hasLocation)}
            
            <div class="availability-pricing-section" id="property-availability">
                <div class="container">
                    <h2 class="section-title">Availability & Pricing</h2>
                    ${renderKeyPolicyChips(property)}
                    <div class="availability-pricing-grid">
                        <div class="calendar-container">
                            <h3>Select Your Dates</h3>
                            <div id="calendar-widget"></div>
                        </div>
                        <div class="pricing-container">
                            <h3>Your Stay</h3>
                            <div class="pricing-disclaimer">
                                Prices shown reflect owner-configured rates. Availability may reflect external calendar sync. Final pricing is confirmed directly with the owner.
                            </div>
                            <p class="cancellation-snippet">${getSiteContact().cancellationNote}</p>
                            <div id="price-calculator"></div>
                        </div>
                    </div>
                </div>
            </div>
            
            ${renderWhyBookDirect(property)}
            
            <div class="property-overview-section" id="property-overview">
                <div class="container">
                    <div class="property-overview-grid">
                        <div id="property-stay-details" class="property-stay-details-wrap">
                            <h2 class="section-title property-stay-details-heading">Stay Details</h2>
                            ${renderStayDetailsAtAGlance(property)}
                            ${renderGroupedAmenities(property)}
                            ${renderFormattedDescription(property, isFlorida, city)}
                            ${renderHouseRules(property)}
                        </div>
                        
                        <div>
                            <div style="position: sticky; top: 100px;">
                                <div class="pricing-container" id="quick-pricing">
                                    <h3>Quick Pricing</h3>
                                    <p class="quick-pricing-lead">Rates vary by season—select dates for an estimate.</p>
                                    <button type="button" class="quick-pricing-calendar-link" onclick="scrollToPropertyCalendar()">Select dates above to see total pricing</button>
                                    ${renderListingTrustSidebar(property)}
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            </div>
            
            ${renderBeforeYouArrive(property)}
            ${renderPropertyFAQ(property)}
            ${reviews.length > 0 ? renderReviews(reviews, avgRating, property) : ''}
            ${renderPropertyLocationSection(property)}
            ${renderExploreCards(property)}
            
            <div class="listing-sticky-cta" id="listing-sticky-cta" role="region" aria-label="Book this stay">
                <div class="listing-sticky-cta-inner container">
                    <div class="listing-sticky-cta-estimate" id="listing-sticky-cta-estimate"></div>
                    <div class="listing-sticky-cta-actions">
                        <a class="btn btn-primary btn-sticky" href="#" onclick="event.preventDefault(); showContactModal();">${(typeof isDirectBookingEnabled === 'function' && isDirectBookingEnabled() && isDirectBookableProperty(property)) ? 'Book now' : 'Email to Book'}</a>
                    </div>
                </div>
            </div>
        </div>
        
        <div id="lightbox" class="lightbox" onclick="closeLightbox()">
            <button type="button" class="lightbox-nav lightbox-nav-prev" aria-label="Previous photo" onclick="event.stopPropagation(); lightboxPrev();">
                <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"></polyline></svg>
            </button>
            <div class="lightbox-content" onclick="event.stopPropagation()">
                <button class="lightbox-close" onclick="closeLightbox()" aria-label="Close">×</button>
                <img id="lightbox-image" class="lightbox-image" src="" alt="Enlarged property photo">
                <div id="lightbox-caption" class="lightbox-caption" aria-live="polite"></div>
                <div id="lightbox-counter" class="lightbox-counter" aria-live="polite"></div>
            </div>
            <button type="button" class="lightbox-nav lightbox-nav-next" aria-label="Next photo" onclick="event.stopPropagation(); lightboxNext();">
                <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"></polyline></svg>
            </button>
        </div>
    `;
    
    renderCalendar(property);
    renderPriceCalculator(property);
    initHeroCarousel();
    setTimeout(() => initListingDetailMap(property), 0);
    document.body.classList.add('has-listing-sticky');
}

function renderGallery(property) {
    // Support both old format (array) and new format (categorized object)
    const hasCategories = property.images && typeof property.images === 'object' && !Array.isArray(property.images);
    
    if (!hasCategories) {
        window.categorizedImages = null;
        window.categoryMap = null;
    }
    
    if (hasCategories) {
        return renderCategorizedGallery(property);
    }
    
    // Legacy flat array format
    const mainAlt = generateImageAlt(property, 0);
    const galleryFallback = getFirstImage(property.images);
    const initialCaption = getPhotoCaption(property, property.images[0]);
    
    return `
        <div class="gallery-container">
            <div class="gallery-main">
                <img id="gallery-main-image" src="${property.images[0]}" alt="${mainAlt}" onclick="openLightbox(${0})" data-fallback-src="${galleryFallback}" onerror="galleryImageOnError(this)">
                <div class="gallery-controls">
                    <button class="gallery-btn" onclick="previousImage()" aria-label="Previous image">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor">
                            <polyline points="15 18 9 12 15 6"></polyline>
                        </svg>
                    </button>
                    <button class="gallery-btn" onclick="nextImage()" aria-label="Next image">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor">
                            <polyline points="9 18 15 12 9 6"></polyline>
                        </svg>
                    </button>
                </div>
                <div class="gallery-indicator">
                    <span id="gallery-indicator-text">${currentGalleryIndex + 1} / ${property.images.length}</span>
                </div>
            </div>
            ${initialCaption ? `<div id="gallery-caption" class="gallery-caption" aria-live="polite">${escapeHtml(initialCaption)}</div>` : `<div id="gallery-caption" class="gallery-caption" aria-live="polite" hidden></div>`}
            <div class="gallery-thumbnails">
                ${property.images.map((img, idx) => `
                    <div class="gallery-thumbnail ${idx === 0 ? 'active' : ''}" onclick="selectGalleryImage(${idx})">
                        <img src="${img}" alt="${generateImageAlt(property, idx)}" loading="lazy" data-fallback-src="${galleryFallback}" onerror="galleryImageOnError(this)">
                    </div>
                `).join('')}
            </div>
        </div>
    `;
}

function renderCategorizedGallery(property) {
    const categories = Object.keys(property.images);
    const allImages = [];
    const categoryMap = {};
    
    // Build flat array and category map
    categories.forEach(category => {
        categoryMap[category] = { start: allImages.length, count: property.images[category].length };
        property.images[category].forEach(img => {
            allImages.push({ url: img, category: category });
        });
    });
    
    // Store for global access
    window.categorizedImages = allImages;
    window.categoryMap = categoryMap;
    
    const mainAlt = escapeHtml(`${property.title} — ${allImages[0]?.category || 'Photo'} (1 of ${allImages.length})`);
    const galleryFallback = allImages[0]?.url || '';
    
    return `
        <div class="gallery-container categorized">
            <div class="gallery-categories">
                <button type="button" class="category-btn active" data-category="all" onclick="filterGalleryCategory('all')">
                    All Photos
                    <span class="category-count">${allImages.length}</span>
                </button>
                ${categories.map(cat => `
                    <button type="button" class="category-btn" data-category="${escapeHtml(cat)}" onclick="filterGalleryCategory(${escapeHtml(JSON.stringify(cat))})">
                        ${escapeHtml(cat)}
                        <span class="category-count">${property.images[cat].length}</span>
                    </button>
                `).join('')}
            </div>
            <div class="gallery-main">
                <img id="gallery-main-image" src="${allImages[0]?.url || ''}" alt="${mainAlt}" onclick="openLightbox(0)" data-fallback-src="${galleryFallback}" onerror="galleryImageOnError(this)">
                <div class="gallery-controls">
                    <button class="gallery-btn" onclick="previousImage()" aria-label="Previous image">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor">
                            <polyline points="15 18 9 12 15 6"></polyline>
                        </svg>
                    </button>
                    <button class="gallery-btn" onclick="nextImage()" aria-label="Next image">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor">
                            <polyline points="9 18 15 12 9 6"></polyline>
                        </svg>
                    </button>
                </div>
                <div class="gallery-indicator">
                    <span id="gallery-current-category">${escapeHtml(allImages[0]?.category || '')}</span>
                    <span id="gallery-indicator-text">1 / ${allImages.length}</span>
                </div>
            </div>
            ${(() => {
                const cap = getPhotoCaption(property, allImages[0]?.url || '');
                return cap
                    ? `<div id="gallery-caption" class="gallery-caption" aria-live="polite">${escapeHtml(cap)}</div>`
                    : `<div id="gallery-caption" class="gallery-caption" aria-live="polite" hidden></div>`;
            })()}
            <div class="gallery-thumbnails" id="gallery-thumbnails">
                ${allImages.map((img, idx) => `
                    <div class="gallery-thumbnail ${idx === 0 ? 'active' : ''}" data-category="${escapeHtml(img.category)}" onclick="selectGalleryImage(${idx})">
                        <img src="${img.url}" alt="${escapeHtml(property.title)} — ${escapeHtml(img.category)} (${idx + 1})" loading="lazy" data-fallback-src="${galleryFallback}" onerror="galleryImageOnError(this)">
                    </div>
                `).join('')}
            </div>
        </div>
    `;
}

function filterGalleryCategory(category) {
    const thumbnails = document.querySelectorAll('.gallery-thumbnail');
    const categoryBtns = document.querySelectorAll('.category-btn');

    categoryBtns.forEach(btn => {
        btn.classList.toggle('active', btn.dataset.category === category);
    });

    let firstVisibleIndex = -1;
    thumbnails.forEach((thumb, idx) => {
        if (category === 'all' || thumb.dataset.category === category) {
            thumb.style.display = '';
            if (firstVisibleIndex === -1) firstVisibleIndex = idx;
        } else {
            thumb.style.display = 'none';
        }
    });

    window.activeGalleryFilter = category;

    if (firstVisibleIndex >= 0) {
        selectGalleryImage(firstVisibleIndex);
    }
}

// ==========================================
// Formatted Description Rendering
// ==========================================
function renderFormattedDescription(property, isFlorida, city) {
    const description = property.description;
    
    // Check if description has formatted sections (uses backticks template literal with **)
    if (description.includes('**')) {
        return renderRichDescription(property, description, isFlorida, city);
    }
    
    // Fallback for simple descriptions. description is allowed to contain
    // inline HTML (paragraph markup from config.js); property.title is escaped.
    return `
        <h2>About ${escapeHtml(property.title)}</h2>
        <p class="property-description">${description}</p>
        ${property.webcam ? renderWebcam(property.webcam, property.title) : ''}
        ${isFlorida ? `<details class="seo-more"><summary>More About Booking Direct in ${escapeHtml(city)}</summary><p class="seo-text">Owner-direct stays: no OTA service fees. Final rates are confirmed with the host.</p></details>` : ''}
    `;
}

// Render webcam section - can be iframe or link depending on property config
function renderWebcam(webcamConfig, propertyTitle) {
    // If webcamConfig is a string (legacy), treat as iframe URL
    // If it's an object, use the linkUrl for external link approach
    const isLinkOnly = typeof webcamConfig === 'object' && webcamConfig.linkUrl;
    
    if (isLinkOnly) {
        return `
            <div class="webcam-section">
                <div class="webcam-header">
                    <div class="webcam-icon">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <path d="M23 7l-7 5 7 5V7z"></path>
                            <rect x="1" y="5" width="15" height="14" rx="2" ry="2"></rect>
                        </svg>
                    </div>
                    <h3>Live Beach Webcam</h3>
                </div>
                <a href="${webcamConfig.linkUrl}" target="_blank" rel="noopener noreferrer" class="webcam-link-card">
                    <div class="webcam-preview">
                        <img src="${webcamConfig.previewImage || 'https://images.unsplash.com/photo-1507525428034-b723cf961d3e?w=800&q=80'}" alt="Beach webcam preview">
                        <div class="webcam-play-overlay">
                            <div class="play-button">
                                <svg viewBox="0 0 24 24" fill="currentColor">
                                    <polygon points="5 3 19 12 5 21 5 3"></polygon>
                                </svg>
                            </div>
                            <span>Watch Live Beach Cam</span>
                        </div>
                    </div>
                </a>
                <p class="webcam-description">Click above to view live beach conditions in a new window. See the waves, weather, and beach activity before your visit!</p>
            </div>
        `;
    }
    
    // Fallback to iframe embed
    return `
        <div class="webcam-section">
            <div class="webcam-header">
                <div class="webcam-icon">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <path d="M23 7l-7 5 7 5V7z"></path>
                        <rect x="1" y="5" width="15" height="14" rx="2" ry="2"></rect>
                    </svg>
                </div>
                <h3>Live Beach Webcam</h3>
            </div>
            <div class="webcam-container">
                <iframe 
                    src="${webcamConfig}" 
                    width="640" 
                    height="360" 
                    frameborder="0" 
                    allowfullscreen
                    allow="autoplay *; fullscreen *; encrypted-media *"
                    scrolling="no"
                    title="Live beach webcam at ${propertyTitle}"
                    style="width: 100%; height: 100%;"
                ></iframe>
            </div>
            <p class="webcam-description">Watch the live beach conditions before your visit! This webcam shows real-time views of the beach area.</p>
        </div>
    `;
}

function renderRichDescription(property, description, isFlorida, city) {
    // Section images - use specific URLs for each section
    const sectionImages = {
        'Location': null,
        'Kitchen': null,
        'Sleeping Arrangements': null,
        'Majestic Sun & Seascape Resort Amenities': 'https://media.scurto.net/cdn-cgi/image/width=1920/2060/media/5204-seascape-golf-beach-tennis-resort-in-destin.jpg',
        'Things to Do': 'https://media.scurto.net/cdn-cgi/image/width=1920/2060/media/5229-3.jpg'
    };
    
    // Section icons mapping
    const sectionIcons = {
        'Location': '<path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path><circle cx="12" cy="10" r="3"></circle>',
        'Kitchen': '<path d="M18 8h1a4 4 0 0 1 0 8h-1"></path><path d="M2 8h16v9a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4V8z"></path><line x1="6" y1="1" x2="6" y2="4"></line><line x1="10" y1="1" x2="10" y2="4"></line><line x1="14" y1="1" x2="14" y2="4"></line>',
        'Sleeping Arrangements': '<path d="M2 4v11a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V4"></path><path d="M2 10h20"></path><path d="M6 10V7a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v3"></path><circle cx="17" cy="6" r="2"></circle>',
        'Majestic Sun & Seascape Resort Amenities': '<path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path><polyline points="9 22 9 12 15 12 15 22"></polyline>',
        'Tidewater Beach Resort Amenities': '<path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path><polyline points="9 22 9 12 15 12 15 22"></polyline>',
        'Things to Do': '<circle cx="12" cy="12" r="10"></circle><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"></polygon>',
        'About Tidewater Resort': '<path d="M19 21V5a2 2 0 0 0-2-2H7a2 2 0 0 0-2 2v16"></path><path d="M1 21h22"></path><path d="M9 7h1"></path><path d="M9 11h1"></path><path d="M9 15h1"></path><path d="M14 7h1"></path><path d="M14 11h1"></path><path d="M14 15h1"></path>',
        'Registration': '<path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"></path><rect x="8" y="2" width="8" height="4" rx="1" ry="1"></rect><path d="M9 14l2 2 4-4"></path>'
    };
    
    // Split by sections marked with **
    const sections = description.split(/\*\*([^*]+)\*\*/g);
    
    let html = '<div class="rich-description">';
    
    // First section is the intro (About)
    if (sections[0].trim()) {
        const introParagraphs = sections[0].trim().split('\n\n');
        const previewParagraphs = introParagraphs.slice(0, 1); // Show first 1 paragraph
        const remainingParagraphs = introParagraphs.slice(1);
        const hasMore = remainingParagraphs.length > 0;
        
        html += `
            <div class="description-section description-intro">
                <div class="section-header">
                    <div class="section-icon">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <circle cx="12" cy="12" r="10"></circle>
                            <line x1="12" y1="16" x2="12" y2="12"></line>
                            <line x1="12" y1="8" x2="12.01" y2="8"></line>
                        </svg>
                    </div>
                    <h2>About ${escapeHtml(property.title)}</h2>
                </div>
                <div class="section-content">
                    <div class="description-preview">
                        ${previewParagraphs.map(p => `<p>${p.trim()}</p>`).join('')}
                    </div>
                    ${hasMore ? `
                        <div class="description-full" style="display: none;">
                            ${remainingParagraphs.map(p => `<p>${p.trim()}</p>`).join('')}
                        </div>
                        <button class="read-more-btn" onclick="toggleDescription(this)">
                            <span class="read-more-text">Read more</span>
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                                <polyline points="6 9 12 15 18 9"></polyline>
                            </svg>
                        </button>
                    ` : ''}
                </div>
            </div>
        `;
    }
    
    // Sections that should be collapsible
    const collapsibleSections = ['Location'];
    
    // Process remaining sections
    for (let i = 1; i < sections.length; i += 2) {
        const title = sections[i];
        const content = sections[i + 1] || '';
        
        if (!title || !content.trim()) continue;
        
        const sectionImage = sectionImages[title];
        const sectionIcon = sectionIcons[title] || '<circle cx="12" cy="12" r="10"></circle>';
        const isCollapsible = collapsibleSections.includes(title);
        
        // Parse content into paragraphs for collapsible sections
        let sectionContentHtml = '';
        if (isCollapsible) {
            const paragraphs = content.trim().split('\n\n');
            const previewParagraphs = paragraphs.slice(0, 1); // Show first paragraph
            const remainingParagraphs = paragraphs.slice(1);
            const hasMore = remainingParagraphs.length > 0;
            
            sectionContentHtml = `
                <div class="description-preview">
                    ${formatSectionContent(previewParagraphs.join('\n\n'))}
                </div>
                ${hasMore ? `
                    <div class="description-full" style="display: none;">
                        ${formatSectionContent(remainingParagraphs.join('\n\n'))}
                    </div>
                    <button class="read-more-btn" onclick="toggleDescription(this)">
                        <span class="read-more-text">Read more</span>
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <polyline points="6 9 12 15 18 9"></polyline>
                        </svg>
                    </button>
                ` : ''}
            `;
        } else {
            sectionContentHtml = formatSectionContent(content);
        }
        
        let mediaContent = '';
        if (sectionImage) {
            mediaContent = `
                <div class="section-image">
                    <img src="${escapeHtml(sectionImage)}" alt="${escapeHtml(title)} at ${escapeHtml(property.title)}" loading="lazy">
                </div>
            `;
        }
        
        html += `
            <div class="description-section ${sectionImage ? 'has-media' : ''}">
                <div class="section-header">
                    <div class="section-icon">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            ${sectionIcon}
                        </svg>
                    </div>
                    <h3>${title}</h3>
                </div>
                ${mediaContent}
                <div class="section-content">
                    ${sectionContentHtml}
                </div>
            </div>
        `;
    }
    
    // Add webcam after all sections
    if (property.webcam) {
        html += renderWebcam(property.webcam, property.title);
    }
    
    // Optional SEO blurb — collapsed so the page reads for guests first
    if (isFlorida) {
        html += `
            <details class="seo-more">
                <summary>More About Booking Direct in ${escapeHtml(city)}</summary>
                <p class="seo-text">Owner-direct stays: no OTA service fees. Rates and availability are confirmed with the host when you book.</p>
            </details>`;
    }
    
    html += '</div>';
    return html;
}

function formatSectionContent(content) {
    const lines = content.trim().split('\n');
    let html = '';
    let inList = false;
    let currentSubsection = '';
    
    // Link mapping for business names
    const businessLinks = {
        '2 Birds Coffee & Café': 'https://www.2birdscafe.com/our-menu',
        'Acme Oyster House': 'https://www.acmeoyster.com',
        'Mezcal Cantina Mexican Grill & Tiki Bar (delivery available)': 'https://www.mezcalmexicangrill.com',
        'Moo La-La Ice Cream & Fudge': 'https://www.facebook.com/Moo-La-La-421589887923136',
        'Thrills Laser Tag & Arcade': 'https://www.thrillslasertag.com',
        'Wine, spirits, and boutique shopping': 'https://seascape-spirits.com'
    };
    
    // Helper function to convert URLs to clickable links
    const linkifyUrls = (text) => {
        const urlRegex = /(https?:\/\/[^\s<]+)/g;
        return text.replace(urlRegex, '<a href="$1" target="_blank" rel="noopener noreferrer" class="content-link">$1</a>');
    };
    
    // Helper function to linkify business names
    const linkifyBusinesses = (text) => {
        let result = text;
        for (const [name, url] of Object.entries(businessLinks)) {
            if (result.includes(name)) {
                result = result.replace(name, `<a href="${url}" target="_blank" rel="noopener noreferrer">${name}</a>`);
            }
        }
        return result;
    };
    
    for (const line of lines) {
        const trimmedLine = line.trim();
        
        if (!trimmedLine) {
            if (inList) {
                html += '</ul>';
                inList = false;
            }
            continue;
        }
        
        // Check for subsection headers (italic style with *)
        if (trimmedLine.startsWith('*') && trimmedLine.endsWith('*') && !trimmedLine.startsWith('• ')) {
            if (inList) {
                html += '</ul>';
                inList = false;
            }
            const subsectionTitle = trimmedLine.replace(/\*/g, '').replace(/ - .*$/, '');
            const subsectionSubtitle = trimmedLine.includes(' - ') ? trimmedLine.split(' - ')[1].replace(/\*$/, '') : '';
            html += `<div class="subsection-header"><h4>${subsectionTitle}</h4>${subsectionSubtitle ? `<span>${subsectionSubtitle}</span>` : ''}</div>`;
            continue;
        }
        
        // Check for bullet points
        if (trimmedLine.startsWith('•')) {
            if (!inList) {
                html += '<ul class="feature-list">';
                inList = true;
            }
            const itemText = trimmedLine.substring(1).trim();
            html += `<li>${linkifyBusinesses(linkifyUrls(itemText))}</li>`;
            continue;
        }
        
        // Regular paragraph
        if (inList) {
            html += '</ul>';
            inList = false;
        }
        // Check if this is a section intro (ends with ":")
        const isIntro = trimmedLine.endsWith(':') && trimmedLine.length > 30;
        const className = isIntro ? 'section-intro-text' : '';
        html += `<p class="${className}">${linkifyBusinesses(linkifyUrls(trimmedLine))}</p>`;
    }
    
    if (inList) {
        html += '</ul>';
    }
    
    return html;
}

function renderAmenities(property) {
    const iconMap = {
        wifi: '<path d="M5 12.55a11 11 0 0 1 14.08 0"></path><path d="M1.42 9a16 16 0 0 1 21.16 0"></path><path d="M8.53 16.11a6 6 0 0 1 6.95 0"></path><line x1="12" y1="20" x2="12.01" y2="20"></line>',
        pool: '<rect x="2" y="7" width="20" height="14" rx="2" ry="2"></rect><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"></path>',
        kitchen: '<path d="M18 8h1a4 4 0 0 1 0 8h-1"></path><path d="M2 8h16v9a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4V8z"></path><line x1="6" y1="1" x2="6" y2="4"></line><line x1="10" y1="1" x2="10" y2="4"></line><line x1="14" y1="1" x2="14" y2="4"></line>',
        parking: '<rect x="4" y="4" width="16" height="16" rx="2"></rect><path d="M9 17V7h4a3 3 0 0 1 0 6h-4"></path>',
        ac: '<path d="M14 14.76V3.5a2.5 2.5 0 0 0-5 0v11.26a4.5 4.5 0 1 0 5 0z"></path>',
        tv: '<rect x="2" y="7" width="20" height="15" rx="2" ry="2"></rect><polyline points="17 2 12 7 7 2"></polyline>',
        washer: '<circle cx="12" cy="12" r="10"></circle><path d="M14.31 8l5.74 9.94M9.69 8h11.48M7.38 12l5.74-9.94M9.69 16L3.95 6.06M14.31 16H2.83m13.79-4l-5.74 9.94"></path>',
        beach: '<path d="M17 17L3 3"></path><path d="M3 17h18"></path>',
        hottub: '<circle cx="12" cy="12" r="10"></circle><path d="M8 12h8M12 8v8"></path>',
        fireplace: '<path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 2 7.5a2.5 2.5 0 0 1-5 0z"></path>',
        heating: '<path d="M14 14.76V3.5a2.5 2.5 0 0 0-5 0v11.26a4.5 4.5 0 1 0 5 0z"></path>',
        ski: '<path d="M2 22l20-8M5 12L2 22l3-10zM16 8l3-10"></path>',
        elevator: '<rect x="5" y="2" width="14" height="20" rx="2"></rect><path d="M9 6h6M9 10h6M9 14h6M9 18h6"></path>',
        gym: '<circle cx="12" cy="8" r="2"></circle><path d="M12 10v12M8 14h8M6 18h12"></path>',
        workspace: '<rect x="2" y="3" width="20" height="14" rx="2"></rect><line x1="8" y1="21" x2="16" y2="21"></line><line x1="12" y1="17" x2="12" y2="21"></line>',
        conference: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><path d="M23 21v-2a4 4 0 0 0-3-3.87"></path><path d="M16 3.13a4 4 0 0 1 0 7.75"></path>',
        lagoon: '<path d="M2 12h2a2 2 0 0 1 2 2v1a2 2 0 0 0 2 2 2 2 0 0 0 2-2v-1a2 2 0 0 1 2-2 2 2 0 0 1 2 2v1a2 2 0 0 0 2 2 2 2 0 0 0 2-2v-1a2 2 0 0 1 2-2h2"></path><path d="M2 6h2a2 2 0 0 1 2 2v1a2 2 0 0 0 2 2 2 2 0 0 0 2-2V8a2 2 0 0 1 2-2 2 2 0 0 1 2 2v1a2 2 0 0 0 2 2 2 2 0 0 0 2-2V8a2 2 0 0 1 2-2h2"></path>',
        'indoor-pool': '<rect x="2" y="4" width="20" height="16" rx="2"></rect><path d="M6 12h12"></path><path d="M6 16c1-1 2-1 3 0s2 1 3 0 2-1 3 0 2 1 3 0"></path>',
        spa: '<path d="M12 22c4.97 0 9-2.24 9-5s-4.03-5-9-5-9 2.24-9 5 4.03 5 9 5z"></path><path d="M12 12V2"></path><path d="M8 4c0 1.5.5 3 2 4"></path><path d="M16 4c0 1.5-.5 3-2 4"></path><path d="M12 6c-1 1-2 2-2 4"></path><path d="M12 6c1 1 2 2 2 4"></path>',
        movie: '<rect x="2" y="2" width="20" height="20" rx="2.18" ry="2.18"></rect><line x1="7" y1="2" x2="7" y2="22"></line><line x1="17" y1="2" x2="17" y2="22"></line><line x1="2" y1="12" x2="22" y2="12"></line><line x1="2" y1="7" x2="7" y2="7"></line><line x1="2" y1="17" x2="7" y2="17"></line><line x1="17" y1="17" x2="22" y2="17"></line><line x1="17" y1="7" x2="22" y2="7"></line>',
        arcade: '<rect x="6" y="2" width="12" height="20" rx="2"></rect><line x1="12" y1="18" x2="12.01" y2="18"></line><path d="M9 8h6"></path><path d="M12 5v6"></path>',
        restaurant: '<path d="M3 2v7c0 1.1.9 2 2 2h4a2 2 0 0 0 2-2V2"></path><path d="M7 2v20"></path><path d="M21 15V2v0a5 5 0 0 0-5 5v6c0 1.1.9 2 2 2h3zm0 0v7"></path>',
        grill: '<path d="M3 14h18"></path><path d="M4 9h16"></path><path d="M6 14v4"></path><path d="M18 14v4"></path><rect x="2" y="6" width="20" height="4" rx="1"></rect><path d="M8 2v2"></path><path d="M12 2v2"></path><path d="M16 2v2"></path>'
    };
    
    return `
        <div class="amenities-section">
            <h3>Amenities</h3>
            <div class="amenities-grid">
                ${property.amenities.map(amenity => `
                    <div class="amenity-item">
                        <div class="amenity-icon">
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                                ${iconMap[amenity.icon] || '<circle cx="12" cy="12" r="10"></circle>'}
                            </svg>
                        </div>
                        <span>${amenity.name}</span>
                    </div>
                `).join('')}
            </div>
        </div>
    `;
}

function renderHouseRules(property) {
    const iconMap = {
        'no-smoking': '<circle cx="12" cy="12" r="10"></circle><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"></line>',
        'no-parties': '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path><path d="M13.73 21a2 2 0 0 1-3.46 0"></path><line x1="1" y1="1" x2="23" y2="23"></line>',
        'pets': '<circle cx="12" cy="4" r="2"></circle><path d="M19 13v-2a7 7 0 0 0-14 0v2"></path><path d="M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6"></path>',
        'no-pets': '<circle cx="12" cy="4" r="2"></circle><path d="M19 13v-2a7 7 0 0 0-14 0v2"></path><line x1="1" y1="1" x2="23" y2="23"></line>',
        'checkin': '<circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline>',
        'checkout': '<circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 8 10"></polyline>',
        'quiet': '<path d="M11 5L6 9H2v6h4l5 4V5z"></path><path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"></path>'
    };
    
    return `
        <div class="rules-section">
            <h3>House Rules</h3>
            <div class="rules-grid">
                ${property.houseRules.map(rule => `
                    <div class="rule-item">
                        <div class="rule-icon">
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                                ${iconMap[rule.icon] || '<circle cx="12" cy="12" r="10"></circle>'}
                            </svg>
                        </div>
                        <span>${rule.name}</span>
                    </div>
                `).join('')}
            </div>
        </div>
    `;
}

// ==========================================
// Calendar Functions
// ==========================================
function renderCalendar(property) {
    const container = document.getElementById('calendar-widget');
    const month = currentCalendarMonth.getMonth();
    const year = currentCalendarMonth.getFullYear();
    const firstDay = new Date(year, month, 1);
    const lastDay = new Date(year, month + 1, 0);
    const daysInMonth = lastDay.getDate();
    const startingDayOfWeek = firstDay.getDay();
    
    const monthNames = ['January', 'February', 'March', 'April', 'May', 'June',
                       'July', 'August', 'September', 'October', 'November', 'December'];
    const canGoPrev = calendarMonthKey(currentCalendarMonth) > calendarMonthKey(new Date());
    const canGoNext = calendarMonthKey(currentCalendarMonth) < calendarMonthKey(getPricingCalendarEnd());
    
    let calendarHTML = `
        <div class="calendar">
            <div class="calendar-header">
                <h4>${monthNames[month]} ${year}</h4>
                <div class="calendar-nav">
                    <button type="button" onclick="previousMonth()"${canGoPrev ? '' : ' disabled'} aria-label="Previous month">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <polyline points="15 18 9 12 15 6"></polyline>
                        </svg>
                    </button>
                    <button type="button" onclick="nextMonth()"${canGoNext ? '' : ' disabled'} aria-label="Next month">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <polyline points="9 18 15 12 9 6"></polyline>
                        </svg>
                    </button>
                </div>
            </div>
            <div class="calendar-weekdays">
                <div class="calendar-weekday">Sun</div>
                <div class="calendar-weekday">Mon</div>
                <div class="calendar-weekday">Tue</div>
                <div class="calendar-weekday">Wed</div>
                <div class="calendar-weekday">Thu</div>
                <div class="calendar-weekday">Fri</div>
                <div class="calendar-weekday">Sat</div>
            </div>
            <div class="calendar-days">
    `;
    
    // Empty cells before first day
    for (let i = 0; i < startingDayOfWeek; i++) {
        calendarHTML += '<div class="calendar-day empty"></div>';
    }
    
    // Days of the month
    const merged = getMergedUnavailableDates(property);
    for (let day = 1; day <= daysInMonth; day++) {
        const date = new Date(year, month, day);
        const dateStr = dateToString(date);
        const isPast = isPastCalendarDay(date);
        const isBeyondHorizon = !isPast && isBeyondBookableHorizon(date);
        const isUnavailable = !isPast && merged.includes(dateStr);
        const isCheckout = !isPast && selectedEndDate && dateStr === dateToString(selectedEndDate);

        // Boundary days where someone else's booking starts or ends. Drives the
        // diagonal "split" rendering in CSS so guests can see morning-vs-afternoon
        // availability at turnovers (Airbnb-style half cells).
        const prevDateStr = dateToString(new Date(year, month, day - 1));
        const prevBooked = merged.includes(prevDateStr);
        const isTurnoverCheckin = !isPast && isUnavailable && !prevBooked;
        const isTurnoverCheckout = !isPast && !isUnavailable && prevBooked;

        // A booked night used as our checkout day renders as "selected" (blue),
        // not "booked" (red), since the guest will only stay until that morning.
        const showAsUnavailable = isUnavailable && !isCheckout;
        
        let classes = 'calendar-day';
        if (isPast) {
            classes += ' past';
        } else if (showAsUnavailable) {
            classes += ' unavailable';
        } else if (isBeyondHorizon && !isCheckout) {
            classes += ' beyond-horizon';
        }
        if (isTurnoverCheckin) classes += ' turnover-checkin';
        if (isTurnoverCheckout) classes += ' turnover-checkout';
        
        if (!isPast && selectedStartDate && dateStr === dateToString(selectedStartDate)) {
            classes += ' selected';
        }
        if (isCheckout) {
            classes += ' selected';
        }
        
        if (!isPast && !isUnavailable && selectedStartDate && selectedEndDate) {
            if (date > selectedStartDate && date < selectedEndDate) {
                classes += ' in-range';
            }
        }
        
        const dayTitle = isPast
            ? ' title="Past dates cannot be selected"'
            : isCheckout && isTurnoverCheckin
                ? ' title="Checkout (you leave morning, next guest arrives afternoon)"'
                : isTurnoverCheckin
                    ? ' title="Booked tonight — can be your checkout (morning only)"'
                    : isTurnoverCheckout
                        ? ' title="Available — previous guest checks out this morning"'
                        : showAsUnavailable
                            ? ' title="Booked — not available for check-in"'
                            : isBeyondHorizon && !isCheckout
                                ? ' title="Opens for booking 12 months before check-in"'
                            : '';
        calendarHTML += `<div class="${classes}"${dayTitle} onclick="selectDate(new Date(${year}, ${month}, ${day}))">${day}</div>`;
    }
    
    calendarHTML += `
            </div>
            <div class="calendar-legend">
                <div class="legend-item">
                    <div class="legend-color selected"></div>
                    <span>Selected</span>
                </div>
                <div class="legend-item">
                    <div class="legend-color unavailable"></div>
                    <span>Booked</span>
                </div>
                <div class="legend-item">
                    <div class="legend-color turnover"></div>
                    <span>Turnover day (split = check-in/out possible)</span>
                </div>
                <div class="legend-item">
                    <div class="legend-color beyond-horizon"></div>
                    <span>Opens closer to the date</span>
                </div>
            </div>
            <p class="calendar-horizon-note">You can request a stay starting within the next 12 months. Later nights stay priced on the host calendars and open when they roll inside that window.</p>
        </div>
    `;
    
    container.innerHTML = calendarHTML;
}

function selectDate(date) {
    if (!currentProperty) return;
    
    if (isPastCalendarDay(date)) {
        return;
    }

    if (isBeyondBookableHorizon(date)) {
        if (!selectedStartDate || selectedEndDate || date <= selectedStartDate) return;
        selectedEndDate = date;
        if (stayRangeCrossesUnavailable(selectedStartDate, selectedEndDate, currentProperty)) {
            selectedStartDate = null;
            selectedEndDate = null;
        }
        renderCalendar(currentProperty);
        renderPriceCalculator(currentProperty);
        return;
    }
    
    const dateStr = dateToString(date);
    const isUnavailable = getMergedUnavailableDates(currentProperty).includes(dateStr);

    // An unavailable night cannot be the START of our stay (someone else is occupying
    // it). But it CAN be the checkout day — the previous guest's check-in day is just
    // a morning turnover. stayRangeCrossesUnavailable() below guarantees we never
    // include a booked night in [checkIn, checkOut).
    if (isUnavailable) {
        if (!selectedStartDate || date <= selectedStartDate) return;
        // Force as checkout, even if a checkout was already chosen (this lets the
        // user click a booked date to extend / move the checkout).
        selectedEndDate = date;
    } else if (!selectedStartDate || (selectedStartDate && selectedEndDate)) {
        // Starting new selection
        selectedStartDate = date;
        selectedEndDate = null;
    } else if (date < selectedStartDate) {
        // Selected date is before start date, make it the new start
        selectedEndDate = selectedStartDate;
        selectedStartDate = date;
    } else {
        // Completing the range
        selectedEndDate = date;
    }

    if (selectedStartDate && selectedEndDate) {
        const lo = selectedStartDate < selectedEndDate ? selectedStartDate : selectedEndDate;
        const hi = selectedStartDate < selectedEndDate ? selectedEndDate : selectedStartDate;
        if (stayRangeCrossesUnavailable(lo, hi, currentProperty)) {
            selectedStartDate = null;
            selectedEndDate = null;
        }
    }

    renderCalendar(currentProperty);
    renderPriceCalculator(currentProperty);
}

function previousMonth() {
    if (calendarMonthKey(currentCalendarMonth) <= calendarMonthKey(new Date())) return;
    currentCalendarMonth.setMonth(currentCalendarMonth.getMonth() - 1);
    renderCalendar(currentProperty);
}

function nextMonth() {
    if (calendarMonthKey(currentCalendarMonth) >= calendarMonthKey(getPricingCalendarEnd())) return;
    currentCalendarMonth.setMonth(currentCalendarMonth.getMonth() + 1);
    renderCalendar(currentProperty);
}

// ==========================================
// Price Calculator Functions
// ==========================================
function renderPriceCalculator(property) {
    const container = document.getElementById('price-calculator');
    const quickPricing = document.getElementById('quick-pricing');
    const c = getSiteContact();
    const trustSidebar = renderListingTrustSidebar(property);
    
    if (!selectedStartDate || !selectedEndDate) {
        container.innerHTML = `
            <p style="text-align: center; padding: 2rem 0;">
                <button type="button" class="price-calculator-prompt-link" onclick="scrollToPropertyCalendar()">Select check-in and check-out dates on the calendar to calculate pricing.</button>
            </p>
            <p class="calculator-reply-hint">${escapeHtml(c.replyBlurb)}</p>
        `;
        // Reset quick pricing to default
        if (quickPricing) {
            quickPricing.innerHTML = `
                <h3>Quick Pricing</h3>
                <p class="quick-pricing-lead">Rates vary by season—select dates for an estimate.</p>
                <button type="button" class="quick-pricing-calendar-link" onclick="scrollToPropertyCalendar()">Select dates above to see total pricing</button>
                ${trustSidebar}
            `;
        }
        updateListingStickyCta(property);
        return;
    }
    
    if (typeof renderDirectPriceCalculator === 'function' && renderDirectPriceCalculator(property, trustSidebar)) {
        updateListingStickyCta(property);
        return;
    }

    const nights = getDaysBetweenDates(selectedStartDate, selectedEndDate);
    let nightlyTotal = 0;
    
    // Calculate total for each night with adjustments
    let currentDate = new Date(selectedStartDate);
    const endDate = new Date(selectedEndDate);
    
    while (currentDate < endDate) {
        nightlyTotal += getAdjustedRate(currentDate, property);
        currentDate.setDate(currentDate.getDate() + 1);
    }
    
    // Apply extended-stay uplift (baked into the "Nightly Rate" row per owner directive
    // 2026-07-06 afternoon — no separate line item). Must run BEFORE cleaning fee / tax
    // so the tax base includes the uplift and the "Nightly Rate" value shown to the
    // guest matches the amount that flows into the total.
    nightlyTotal = applyExtendedStayUplift(nightlyTotal, nights, property);
    
    const cleaningFee = property.cleaningFee;
    const subtotal = nightlyTotal + cleaningFee;
    const tax = subtotal * property.taxRate;
    // Resort Registration Fee is a third-party pass-through paid directly to the Tidewater HOA.
    // Removed from the price calculator on 2026-07-06 (Pricing/Logistics cleanup) per owner
    // directive — surfacing a fee we don't collect misrepresented what StayAtFlorida is charging.
    // The fee now lives in Before You Arrive (Card 1) with its own `Register with the Resort`
    // button. See docs/listings/TW2111/MASTER.md §21 Placement rule for the canonical policy.
    // Do not re-add a "fee disclosure note" beneath the calculator — Before You Arrive is the
    // single canonical surface for this fee.
    const total = subtotal + tax;

    const avgNightlyRate = Math.round(nightlyTotal / nights);

    container.innerHTML = `
        <div class="price-breakdown">
            <div class="price-line">
                <span class="price-label">
                    Nightly Rate
                    <span class="price-line-note">${nights} ${nights === 1 ? 'night' : 'nights'}</span>
                </span>
                <span class="price-value">${formatCurrency(nightlyTotal)}</span>
            </div>
            <div class="price-line">
                <span class="price-label">Cleaning Fee</span>
                <span class="price-value">${formatCurrency(cleaningFee)}</span>
            </div>
            <div class="price-line">
                <span class="price-label">Taxes</span>
                <span class="price-value">${formatCurrency(tax)}</span>
            </div>
            <div class="price-line total price-line--estimated-total">
                <span class="price-label">Estimated Total</span>
                <span class="price-total">${formatCurrency(total)}</span>
            </div>
            <p class="price-trust-note" data-testid="price-trust-note">No OTA service fees when booking direct.</p>
        </div>
        <p class="calculator-reply-hint">${escapeHtml(c.replyBlurb)} Final details are confirmed by email.</p>
        <button class="btn btn-primary" style="width: 100%;" onclick="showContactModal()">
            Email to Reserve These Dates
        </button>
    `;
    
    // Update Quick Pricing sidebar with calculated total
    if (quickPricing) {
        const checkInStr = selectedStartDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
        const checkOutStr = selectedEndDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
        const damageDeposit = getRefundableDamageDeposit(property);
        const depositLine = damageDeposit > 0
            ? `<p class="quick-pricing-deposit"><span class="quick-pricing-deposit-amount">${formatCurrency(damageDeposit)}</span> Refundable damage deposit</p>`
            : '';
        
        quickPricing.innerHTML = `
            <h3>Booking Summary</h3>
            <div class="quick-pricing-dates" style="font-size: 0.875rem; color: var(--text-secondary); margin-bottom: 0.75rem;">
                ${checkInStr} – ${checkOutStr} (${nights} ${nights === 1 ? 'night' : 'nights'})
            </div>
            <div class="property-price" style="margin-bottom: 0.5rem;">
                ${formatCurrency(total)}
                <span style="font-size: 0.875rem; font-weight: normal;">estimated total</span>
            </div>
            ${depositLine}
            <button class="btn btn-primary btn-sm" style="width: 100%;" onclick="showContactModal()">
                Email to Reserve These Dates
            </button>
            ${trustSidebar}
        `;
    }
    updateListingStickyCta(property);
}

// ==========================================
// Gallery Functions
// ==========================================
/** If a VRBO/CDN thumbnail 404s, show the first gallery image once (avoids broken icon). */
function galleryImageOnError(img) {
    if (img.dataset.galleryFbDone) return;
    const fb = img.getAttribute('data-fallback-src');
    if (!fb || img.src === fb) return;
    img.dataset.galleryFbDone = '1';
    img.src = fb;
}

function selectGalleryImage(index) {
    if (!currentProperty) return;
    
    currentGalleryIndex = index;
    const mainImage = document.getElementById('gallery-main-image');
    
    // Handle categorized vs flat array
    const hasCategories = window.categorizedImages && window.categorizedImages.length > 0;
    
    if (hasCategories) {
        const img = window.categorizedImages[index];
        mainImage.removeAttribute('data-gallery-fb-done');
        mainImage.src = img.url;
        mainImage.alt = `${currentProperty.title} - ${img.category}`;
        
        // Update category indicator
        const categoryIndicator = document.getElementById('gallery-current-category');
        if (categoryIndicator) categoryIndicator.textContent = img.category;
        
        document.getElementById('gallery-indicator-text').textContent = 
            `${index + 1} / ${window.categorizedImages.length}`;
    } else {
        mainImage.removeAttribute('data-gallery-fb-done');
        mainImage.src = currentProperty.images[index];
        mainImage.alt = generateImageAlt(currentProperty, index);
        document.getElementById('gallery-indicator-text').textContent = 
            `${index + 1} / ${currentProperty.images.length}`;
    }
    
    // Update caption if the property has a photoCaptions map.
    const captionEl = document.getElementById('gallery-caption');
    if (captionEl) {
        const cap = getPhotoCaptionByIndex(currentProperty, index);
        if (cap) {
            captionEl.textContent = cap;
            captionEl.hidden = false;
        } else {
            captionEl.textContent = '';
            captionEl.hidden = true;
        }
    }
    
    // Update thumbnails
    document.querySelectorAll('.gallery-thumbnail').forEach((thumb, idx) => {
        thumb.classList.toggle('active', idx === index);
    });
}

function previousImage() {
    if (!currentProperty) return;
    
    const hasCategories = window.categorizedImages && window.categorizedImages.length > 0;
    const totalImages = hasCategories ? window.categorizedImages.length : currentProperty.images.length;
    
    currentGalleryIndex = (currentGalleryIndex - 1 + totalImages) % totalImages;
    selectGalleryImage(currentGalleryIndex);
}

function nextImage() {
    if (!currentProperty) return;
    
    const hasCategories = window.categorizedImages && window.categorizedImages.length > 0;
    const totalImages = hasCategories ? window.categorizedImages.length : currentProperty.images.length;
    
    currentGalleryIndex = (currentGalleryIndex + 1) % totalImages;
    selectGalleryImage(currentGalleryIndex);
}

let lastFocusedBeforeLightbox = null;

function getGalleryTotal() {
    if (!currentProperty) return 0;
    const hasCategories = window.categorizedImages && window.categorizedImages.length > 0;
    return hasCategories ? window.categorizedImages.length : currentProperty.images.length;
}

function updateLightboxImage(index) {
    if (!currentProperty) return;
    const lightboxImage = document.getElementById('lightbox-image');
    const counter = document.getElementById('lightbox-counter');
    const captionEl = document.getElementById('lightbox-caption');
    const hasCategories = window.categorizedImages && window.categorizedImages.length > 0;
    const total = getGalleryTotal();
    if (hasCategories) {
        const item = window.categorizedImages[index];
        lightboxImage.src = item.url;
        lightboxImage.alt = `${currentProperty.title} — ${item.category} photo (${index + 1})`;
        if (counter) counter.textContent = `${index + 1} / ${total} · ${item.category}`;
    } else {
        lightboxImage.src = currentProperty.images[index];
        lightboxImage.alt = generateImageAlt(currentProperty, index);
        if (counter) counter.textContent = `${index + 1} / ${total}`;
    }
    if (captionEl) {
        const cap = getPhotoCaptionByIndex(currentProperty, index);
        if (cap) {
            captionEl.textContent = cap;
            captionEl.hidden = false;
        } else {
            captionEl.textContent = '';
            captionEl.hidden = true;
        }
    }
}

function openLightbox(index) {
    if (!currentProperty) return;

    const lightbox = document.getElementById('lightbox');
    currentGalleryIndex = index;
    updateLightboxImage(index);

    lastFocusedBeforeLightbox = document.activeElement;
    lightbox.setAttribute('role', 'dialog');
    lightbox.setAttribute('aria-modal', 'true');
    lightbox.setAttribute('aria-label', `${currentProperty.title} photo gallery`);
    lightbox.classList.add('active');
    const closeBtn = lightbox.querySelector('.lightbox-close');
    if (closeBtn) setTimeout(() => closeBtn.focus(), 50);
}

function lightboxPrev() {
    const total = getGalleryTotal();
    if (!total) return;
    currentGalleryIndex = (currentGalleryIndex - 1 + total) % total;
    updateLightboxImage(currentGalleryIndex);
    selectGalleryImage(currentGalleryIndex);
}

function lightboxNext() {
    const total = getGalleryTotal();
    if (!total) return;
    currentGalleryIndex = (currentGalleryIndex + 1) % total;
    updateLightboxImage(currentGalleryIndex);
    selectGalleryImage(currentGalleryIndex);
}

function closeLightbox() {
    const lightbox = document.getElementById('lightbox');
    lightbox.classList.remove('active');
    if (lastFocusedBeforeLightbox && typeof lastFocusedBeforeLightbox.focus === 'function') {
        try { lastFocusedBeforeLightbox.focus(); } catch (e) { /* element may be gone */ }
    }
    lastFocusedBeforeLightbox = null;
}

// ==========================================
// Explore Cards Functions
// ==========================================
function renderExploreCards(property) {
    // Determine location-specific content
    const isDestin = property && (property.location.includes('Destin') || property.location.includes('Miramar'));
    
    const locationData = isDestin ? {
        name: "Miramar Beach",
        cards: [
            {
                title: "Restaurants",
                image: "https://images.unsplash.com/photo-1555396273-367ea4eb4db5?w=800&q=80",
                link: "https://www.destinflorida.com/dining"
            },
            {
                title: "Events",
                image: "https://images.unsplash.com/photo-1478147427282-58a87a120781?w=800&q=80",
                link: "https://www.destinflorida.com/events"
            },
            {
                title: "Things To Do",
                image: "https://images.unsplash.com/photo-1507525428034-b723cf961d3e?w=800&q=80",
                link: "https://www.destinflorida.com/things-to-do"
            }
        ]
    } : {
        name: "Panama City Beach",
        cards: [
            {
                title: "Restaurants",
                image: "https://assets.simpleviewinc.com/sv-panamacitybeach/image/upload/c_fill,f_avif,h_907,q_65,w_1920/v1/cms_resources/clients/panamacitybeach/DRINKS_PCB_232A7974_CC_3f6898c7-d679-4b44-803a-2430c7fd90d7.png",
                link: "https://www.visitpanamacitybeach.com/restaurants/"
            },
            {
                title: "Events",
                image: "https://images.unsplash.com/photo-1533174072545-7a4b6ad7a6c3?w=800&q=80",
                link: "https://www.visitpanamacitybeach.com/events/#calendar"
            },
            {
                title: "Things To Do",
                image: "https://images.unsplash.com/photo-1505142468610-359e7d316be0?w=800&q=80",
                link: "https://www.visitpanamacitybeach.com/things-to-do/"
            }
        ]
    };
    
    return `
        <div class="explore-section">
            <div class="container">
                <h2 class="section-title">Explore ${locationData.name}</h2>
                <div class="explore-cards-grid">
                    ${locationData.cards.map(card => `
                        <a href="${card.link}" target="_blank" rel="noopener noreferrer" class="explore-card">
                            <div class="explore-card-image">
                                <img src="${card.image}" alt="${card.title} in ${locationData.name}" loading="lazy">
                            </div>
                            <div class="explore-card-title">${card.title}</div>
                        </a>
                    `).join('')}
                </div>
            </div>
        </div>
    `;
}

// ==========================================
// Reviews Functions
// ==========================================
const REVIEWS_PREVIEW_COUNT = 3;
const HOMEPAGE_REVIEWS_COUNT = 6;
// Long-review truncation parameters. The per-review "Read more" is applied at
// the TEXT level (JS-driven, not CSS `-webkit-line-clamp`) so it works
// deterministically across all viewports, all fonts, and inside the initially
// hidden `.reviews-more-panel` (measurement-free). See truncateReviewText() +
// renderReviewListItem() + toggleReviewText().
//
// - `TARGET_CHARS` is the desired preview length after truncation. The
//   truncator will back off to the last word boundary at or before this, so
//   the visible preview may be a bit shorter.
// - `MIN_GAIN` is the minimum char count that MUST be hidden for the button
//   to render. If the full body is only 10-20 chars longer than the preview
//   (rare, but possible with word-boundary snapping), we skip the toggle
//   entirely — no fake "Read more" that reveals a sentence-fragment. See
//   BRAND_GUIDELINES "Long-review preview and expand".
const REVIEW_PREVIEW_TARGET_CHARS = 220;
const REVIEW_PREVIEW_MIN_GAIN = 60;
// Per-platform "Verified X Guest" attribution — reverses the same-day 2026-07-06
// morning "unified Verified guest" decision. Reasoning: each OTA badge is an
// independent trust signal (VRBO/Airbnb/Booking.com each verify guest identity +
// stay); collapsing them loses discriminative value. Fallback: legacy MS811
// reviews have no `platform` field and gracefully degrade to `Verified Guest`.
// See MASTER §23 for policy-decision history.
const REVIEW_PLATFORM_LABELS = {
    vrbo: 'Verified VRBO Guest',
    airbnb: 'Verified Airbnb Guest',
    booking: 'Verified Booking.com Guest'
};

/**
 * Score a single review for homepage display. Higher = more likely to feature.
 * Deterministic so the featured set stays stable across page loads, and so
 * adding a review in config.js just re-ranks without hand-picking.
 * Prefers: named authors, medium-length comments (fits a card nicely), recent dates.
 */
function scoreHomepageReview(review) {
    let score = 0;
    const author = (review && review.author) ? String(review.author).trim() : '';
    if (author && author.toLowerCase() !== 'guest') score += 10;
    const len = ((review && review.comment) || '').length;
    if (len >= 80 && len <= 240) score += 6;
    else if (len > 240 && len <= 360) score += 3;
    else if (len >= 40) score += 1;
    const year = parseInt(String((review && review.date) || '').slice(0, 4), 10);
    if (!Number.isNaN(year)) {
        if (year >= 2024) score += 3;
        else if (year >= 2022) score += 1;
    }
    return score;
}

/**
 * Round-robin interleave top-ranked reviews from each property so the homepage
 * features both listings even when one has far more reviews than the other.
 */
function getHomepageReviews(targetCount) {
    const byProperty = {};
    PROPERTIES.forEach(p => {
        const list = (typeof REVIEWS === 'object' && REVIEWS && REVIEWS[p.id]) ? REVIEWS[p.id] : [];
        const ranked = list
            .map(r => ({ review: r, propertyId: p.id, score: scoreHomepageReview(r) }))
            .sort((a, b) => {
                if (b.score !== a.score) return b.score - a.score;
                const da = new Date(a.review.date || 0).getTime() || 0;
                const db = new Date(b.review.date || 0).getTime() || 0;
                if (db !== da) return db - da;
                return (a.review.id || 0) - (b.review.id || 0);
            });
        if (ranked.length > 0) byProperty[p.id] = ranked;
    });
    const pids = Object.keys(byProperty);
    const featured = [];
    let i = 0;
    while (featured.length < targetCount) {
        let addedThisRound = false;
        for (const pid of pids) {
            const item = byProperty[pid][i];
            if (item) {
                featured.push(item);
                addedThisRound = true;
                if (featured.length >= targetCount) break;
            }
        }
        if (!addedThisRound) break;
        i += 1;
    }
    return featured;
}

function getReviewAggregate() {
    let total = 0;
    let sum = 0;
    let propertyCount = 0;
    if (typeof REVIEWS === 'object' && REVIEWS) {
        Object.keys(REVIEWS).forEach(pid => {
            const list = REVIEWS[pid] || [];
            if (list.length > 0) propertyCount += 1;
            total += list.length;
            sum += list.reduce((acc, r) => acc + (Number(r.rating) || 0), 0);
        });
    }
    const avg = total > 0 ? sum / total : 0;
    const avgFormatted = (Math.round(avg * 10) / 10).toFixed(1);
    return { total, propertyCount, avg, avgFormatted };
}

function getPropertyShortName(property) {
    if (!property) return '';
    // "Tidewater Beach Resort - 3BR Beachfront Condo" -> "Tidewater Beach Resort"
    // "Westlight" -> "Westlight" (post-2026-07-09 rebrand — legacy "Majestic Sun 811" retired)
    return String(property.title || '').split(/[-–—]/)[0].trim();
}

function renderHomepageReviewCard(entry) {
    const { review, propertyId } = entry;
    const property = PROPERTIES.find(p => p.id === propertyId);
    const shortName = getPropertyShortName(property);
    const href = getListingRelativePath(propertyId);
    return `
        <article class="home-review-card">
            <div class="home-review-stars" aria-label="${review.rating} out of 5 stars">
                ${renderStars(review.rating)}
            </div>
            <blockquote class="home-review-quote">${escapeHtml(review.comment)}</blockquote>
            <footer class="home-review-meta">
                <div class="home-review-author">${escapeHtml(review.author)}</div>
                <div class="home-review-sub">
                    <span class="home-review-date">${formatDate(review.date)}</span>
                    ${shortName ? `<span class="home-review-sep" aria-hidden="true">&middot;</span><a class="home-review-property" href="${href}" onclick="event.preventDefault(); navigateToProperty(${propertyId});">${escapeHtml(shortName)}</a>` : ''}
                </div>
            </footer>
        </article>
    `;
}

function renderHomepageReviews() {
    const section = document.getElementById('home-reviews');
    const grid = document.getElementById('home-reviews-grid');
    const ctaRow = document.getElementById('home-reviews-cta');
    const description = section ? section.querySelector('.home-reviews-description') : null;
    if (!section || !grid || !ctaRow) return;

    const featured = getHomepageReviews(HOMEPAGE_REVIEWS_COUNT);
    if (featured.length === 0) {
        section.hidden = true;
        return;
    }

    const { total, avgFormatted } = getReviewAggregate();
    if (description) {
        description.textContent = `${avgFormatted}\u2605 average across ${total} verified guest reviews.`;
    }

    grid.innerHTML = featured.map(renderHomepageReviewCard).join('');

    // Homepage `Loved by Guests` bottom CTA row REMOVED per owner directive
    // 2026-07-06 late-evening. Rationale: two side-by-side `View All` buttons
    // (one per property) read as redundant and slightly ambiguous — users
    // reach per-property reviews via the property cards in the "Signature
    // Properties" section above (each card's `View Property` button lands on
    // the property page, which includes the full reviews section). The
    // featured review grid alone communicates the trust signal; a bottom
    // CTA on this section isn't necessary. If a future pass wants a single
    // consolidated CTA, restore this block using a single anchor rather than
    // one-per-property. The `#home-reviews-cta` element in `index.html` is
    // left in place but empty — it self-collapses via `:empty` in CSS or by
    // being an empty inline flex row.
    ctaRow.innerHTML = '';

    section.hidden = false;
}

/**
 * Build the sources-based trust line for the aggregate summary. Returns a
 * copy-ready string like `Verified Reviews from Airbnb & VRBO` when review
 * platforms are known, or the generic `Verified Guest Reviews` when they
 * aren't. Never invents a source that isn't present in the array.
 *
 * Platform display order is FIXED (Airbnb → VRBO → Booking.com) to match the
 * user-facing example format from the 2026-07-06 late-evening copy refinement
 * directive; ordering by review count would rearrange the header every time
 * a review is added and hurts brand-consistent typography. Two-source case
 * joins with `&`, three-source case with `,` + `&` (Oxford-comma-less).
 */
function buildReviewSourcesLabel(reviews) {
    const platformLabelMap = { vrbo: 'VRBO', airbnb: 'Airbnb', booking: 'Booking.com' };
    const preferredOrder = ['airbnb', 'vrbo', 'booking'];
    const present = new Set();
    if (Array.isArray(reviews)) {
        reviews.forEach(r => {
            if (r && typeof r.platform === 'string' && platformLabelMap[r.platform]) {
                present.add(r.platform);
            }
        });
    }
    const ordered = preferredOrder.filter(p => present.has(p));
    if (ordered.length === 0) return 'Verified Guest Reviews';
    const labels = ordered.map(p => platformLabelMap[p]);
    if (labels.length === 1) return `Verified Reviews from ${labels[0]}`;
    if (labels.length === 2) return `Verified Reviews from ${labels[0]} & ${labels[1]}`;
    const last = labels.pop();
    return `Verified Reviews from ${labels.join(', ')} & ${last}`;
}

/**
 * Bold-wrap key phrases from `highlights[]` inside a review comment, preserving
 * escapeHtml safety and avoiding nested <strong> tags when phrases overlap.
 *
 * Strategy: match all highlight phrases (case-insensitive) against the raw text
 * to build a sorted, non-overlapping list of match ranges, then emit HTML in a
 * single pass — escapeHtml-ing the surrounding text and each matched range.
 * Longer phrases claim overlap regions first, so "great host" beats "host".
 *
 * Highlights are curated per-review in config.js; keep to 1-3 short phrases per
 * review (see BRAND_GUIDELINES.md "Reviews on the direct site").
 */
function renderReviewComment(text, highlights) {
    const raw = String(text == null ? '' : text);
    if (!raw) return '';
    const list = Array.isArray(highlights) ? highlights.filter(h => typeof h === 'string' && h.length > 0) : [];
    if (list.length === 0) return escapeHtml(raw);

    const lowerRaw = raw.toLowerCase();
    const ranges = [];
    const sorted = list.slice().sort((a, b) => b.length - a.length);
    sorted.forEach(phrase => {
        const lowerPhrase = phrase.toLowerCase();
        let idx = 0;
        while (idx <= lowerRaw.length - lowerPhrase.length) {
            const found = lowerRaw.indexOf(lowerPhrase, idx);
            if (found === -1) break;
            const start = found;
            const end = found + lowerPhrase.length;
            const overlaps = ranges.some(r => start < r.end && end > r.start);
            if (!overlaps) ranges.push({ start, end });
            idx = end;
        }
    });
    if (ranges.length === 0) return escapeHtml(raw);
    ranges.sort((a, b) => a.start - b.start);

    let out = '';
    let cursor = 0;
    ranges.forEach(r => {
        out += escapeHtml(raw.slice(cursor, r.start));
        out += `<strong class="review-highlight">${escapeHtml(raw.slice(r.start, r.end))}</strong>`;
        cursor = r.end;
    });
    out += escapeHtml(raw.slice(cursor));
    return out;
}

/**
 * Truncate raw review text at a natural word boundary near `targetLength`, and
 * append an ellipsis. Preserves at least one full word before the cut and never
 * mid-word-cuts. Returns the untouched string if it's already short enough or
 * within one word of the target (avoids "…" that saves 3 chars).
 *
 * Kept simple deliberately — we want a deterministic preview that's shorter than
 * the full text by a meaningful amount, so the per-review "Read more" toggle
 * reveals visibly more content when clicked. Bug root cause on the CSS
 * `-webkit-line-clamp` approach was that flex-item children of `.review-item-body`
 * got their `display: -webkit-box` downgraded to `flow-root`, so the clamp never
 * activated and "expand" showed the same content that was already visible. This
 * text-level truncation bypasses that entire class of layout race.
 */
function truncateReviewText(raw, targetLength) {
    if (typeof raw !== 'string') return '';
    const target = Math.max(40, targetLength | 0);
    if (raw.length <= target) return raw;
    // Cut at target, then back off to the last word boundary (space, newline,
    // punctuation). Trailing sentence-ending punctuation is stripped so the
    // ellipsis reads cleanly.
    let cut = raw.slice(0, target);
    const wsIdx = cut.search(/\s\S*$/);
    if (wsIdx > target * 0.5) cut = cut.slice(0, wsIdx);
    cut = cut.replace(/[\s\.,;:!\?—–\-]+$/, '');
    return cut + '…';
}

/**
 * Per-review expand/collapse handler. Wired via inline onclick from
 * renderReviewListItem() and kept globally accessible (matches the existing
 * `toggleDescription` pattern). Uses aria-expanded on the button so screen
 * readers announce the state transition. Toggles which of `.review-item-text--preview`
 * and `.review-item-text--full` is visible — both are already rendered in the
 * DOM as siblings, so no re-render or measurement is needed.
 */
function toggleReviewText(button) {
    const body = button.closest('.review-item-body');
    if (!body) return;
    const preview = body.querySelector('.review-item-text--preview');
    const full = body.querySelector('.review-item-text--full');
    const labelSpan = button.querySelector('.review-read-more-text');
    if (!preview || !full) return;
    const expanded = button.getAttribute('aria-expanded') === 'true';
    if (expanded) {
        preview.hidden = false;
        full.hidden = true;
        button.setAttribute('aria-expanded', 'false');
        button.classList.remove('expanded');
        if (labelSpan) labelSpan.textContent = button.getAttribute('data-label-more') || 'Read more';
    } else {
        preview.hidden = true;
        full.hidden = false;
        button.setAttribute('aria-expanded', 'true');
        button.classList.add('expanded');
        if (labelSpan) labelSpan.textContent = button.getAttribute('data-label-less') || 'Show less';
    }
}

function renderReviewListItem(review, index) {
    // Per-platform attribution — see REVIEW_PLATFORM_LABELS. Legacy reviews
    // without a `platform` field (currently MS811) gracefully fall back to
    // the generic `Verified Guest` label. Do NOT invent a platform for a
    // review that lacks the field (violates BRAND_GUIDELINES review rules).
    const verifiedLabel = (review.platform && REVIEW_PLATFORM_LABELS[review.platform]) || 'Verified Guest';
    const platformClass = review.platform ? ` review-item-verified--${review.platform}` : '';

    const commentText = String(review.comment == null ? '' : review.comment);
    const fullHtml = renderReviewComment(commentText, review.highlights);

    // Truncation is meaningful only when it hides a substantive chunk of text.
    // We require the full body to be longer than the preview target by at least
    // REVIEW_PREVIEW_MIN_GAIN chars — otherwise the "Read more" reveal is
    // anticlimactic (3-5 additional words is not worth a toggle). See bug
    // report 2026-07-06 evening.
    const previewTargetLen = REVIEW_PREVIEW_TARGET_CHARS;
    const truncated = truncateReviewText(commentText, previewTargetLen);
    const isTruncatable = truncated !== commentText
        && (commentText.length - truncated.length) >= REVIEW_PREVIEW_MIN_GAIN;
    const previewHtml = isTruncatable ? renderReviewComment(truncated, review.highlights) : fullHtml;

    const idSuffix = `review-item-${index}`;
    if (isTruncatable) {
        return `
        <div class="review-list-item review-list-item--truncatable" id="${idSuffix}">
            <div class="review-list-item-head">
                <div class="review-list-item-meta">
                    <span class="review-item-author">${escapeHtml(review.author)}</span>
                    <span class="review-item-verified${platformClass}" aria-label="${verifiedLabel}">${verifiedLabel}</span>
                    <span class="review-item-date">${formatDate(review.date)}</span>
                </div>
                <div class="review-rating" aria-label="${review.rating} out of 5 stars">
                    ${renderStars(review.rating)}
                </div>
            </div>
            <div class="review-item-body">
                <div class="review-item-text review-item-text--preview" id="${idSuffix}-text-preview">${previewHtml}</div>
                <div class="review-item-text review-item-text--full" id="${idSuffix}-text-full" hidden>${fullHtml}</div>
                <button type="button" class="review-read-more-btn"
                    aria-expanded="false" aria-controls="${idSuffix}-text-full"
                    data-label-more="Read more" data-label-less="Show less"
                    onclick="toggleReviewText(this)">
                    <span class="review-read-more-text">Read more</span>
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                        <polyline points="6 9 12 15 18 9"></polyline>
                    </svg>
                </button>
            </div>
        </div>
    `;
    }
    return `
        <div class="review-list-item" id="${idSuffix}">
            <div class="review-list-item-head">
                <div class="review-list-item-meta">
                    <span class="review-item-author">${escapeHtml(review.author)}</span>
                    <span class="review-item-verified${platformClass}" aria-label="${verifiedLabel}">${verifiedLabel}</span>
                    <span class="review-item-date">${formatDate(review.date)}</span>
                </div>
                <div class="review-rating" aria-label="${review.rating} out of 5 stars">
                    ${renderStars(review.rating)}
                </div>
            </div>
            <div class="review-item-text">${fullHtml}</div>
        </div>
    `;
}

function renderReviews(reviews, avgRating, property) {
    // Guest Favorite pinning — one review may opt in via `guestFavorite: true`
    // in config.js. When present it's hoisted OUT of the preview + more-reviews
    // lists (so it doesn't render twice) and pinned above them as a featured
    // card with a "Guest Favorite" badge. See item #8 of the Phase 3 Sprint 1
    // review-section improvement pass (2026-07-06 evening).
    const favIndex = reviews.findIndex(r => r && r.guestFavorite === true);
    const featuredReview = favIndex >= 0 ? reviews[favIndex] : null;
    const listReviews = favIndex >= 0
        ? reviews.slice(0, favIndex).concat(reviews.slice(favIndex + 1))
        : reviews.slice();

    const previewCount = Math.min(REVIEWS_PREVIEW_COUNT, listReviews.length);
    const previewReviews = listReviews.slice(0, previewCount);
    const restReviews = listReviews.slice(previewCount);
    const hasMoreReviews = restReviews.length > 0;
    // Generic labels per owner directive 2026-07-06 (evening) + bug-fix pass.
    // No running count on the button (spec: "Show more reviews", not "Show 22
    // more reviews"). Button only renders when there IS hidden content to
    // reveal (`hasMoreReviews`), enforcing the no-fake-toggles rule.
    const moreLabel = 'Show more reviews';
    const lessLabel = 'Show fewer reviews';

    // Aggregate rating chip — the earlier same-day `hideReviewAggregate: true`
    // decision was REVERSED by the owner (2026-07-06 evening) for TW2111. This
    // property now emits a premium-toned aggregate summary:
    //     ★★★★★ 5.0 · Average Rating · Verified Reviews from Airbnb, VRBO & Booking.com
    // Copy refinement 2026-07-06 late-evening: dropped the "25 Featured Reviews"
    // count in favor of a sources-based trust line ("Verified Reviews from
    // Airbnb & VRBO" style). The count-driven line felt marketing-forward;
    // the sources line is timeless and self-updating (adding a review doesn't
    // change the copy) while doubling as a legitimacy signal — three distinct
    // major OTAs verifying the same property. Fall back to "Verified Guest
    // Reviews" when no `platform` is set on any review (currently MS811).
    // The `hideReviewAggregate` flag is retained as an escape hatch (still
    // suppresses the block when set) but is not active on any property. Do NOT
    // claim an aggregate scoped to more than the published `reviews` set —
    // the 33-review archive averages 4.74, not 5.0. See BRAND_GUIDELINES
    // "Aggregate rating display".
    const hideAggregate = !!(property && property.hideReviewAggregate === true);
    const roundedAvg = Math.round(avgRating * 10) / 10;
    const sourcesLabel = buildReviewSourcesLabel(reviews);
    const aggregateBlock = hideAggregate ? '' : `
                        <div class="reviews-summary reviews-summary--featured" role="group" aria-label="Overall guest rating">
                            <div class="reviews-summary-stars" aria-hidden="true">${renderStars(Math.round(roundedAvg))}</div>
                            <div class="reviews-summary-content">
                                <div class="reviews-summary-headline">
                                    <span class="reviews-summary-rating">${roundedAvg.toFixed(1)}</span>
                                    <span class="reviews-summary-rating-label">Average Rating</span>
                                </div>
                                <div class="reviews-summary-meta">
                                    <span class="reviews-summary-verified">${escapeHtml(sourcesLabel)}</span>
                                </div>
                            </div>
                        </div>`;

    // Loved For chip strip — opt-in per property via `lovedFor: [...]` in
    // config.js. Chips must be supported by review-body themes and/or the
    // Airbnb `Loved for` category-signal capture (see TW2111 reviews archive).
    // Do NOT invent chips. Falsy/empty renders nothing.
    const lovedForList = Array.isArray(property && property.lovedFor)
        ? property.lovedFor.filter(c => typeof c === 'string' && c.trim().length > 0)
        : [];
    const lovedForBlock = lovedForList.length > 0 ? `
                        <div class="reviews-loved-for" role="group" aria-label="What guests love about this property">
                            <span class="reviews-loved-for-label">Loved for</span>
                            <ul class="reviews-loved-for-list">
                                ${lovedForList.map(chip => `<li class="reviews-loved-for-chip">${escapeHtml(chip)}</li>`).join('')}
                            </ul>
                        </div>` : '';

    // Featured "Guest Favorite" card — pinned above the list. Uses a real,
    // opt-in review only (guestFavorite flag on the review record). The index
    // `-1` on the featured item keeps DOM ids from colliding with the list.
    const featuredBlock = featuredReview ? `
                        <div class="review-featured" aria-labelledby="review-featured-badge">
                            <div class="review-featured-badge" id="review-featured-badge">
                                <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                    <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon>
                                </svg>
                                <span>Guest Favorite</span>
                            </div>
                            <div class="review-featured-card">
                                ${renderReviewListItem(featuredReview, -1)}
                            </div>
                        </div>` : '';

    // Post-reviews CTA — soft conversion prompt below the review list. Links
    // to the same `#property-availability` anchor as the hero-level "Check
    // Availability" button (see line ~1843) and uses the same click handler
    // (`scrollToPropertyCalendar`) so the scroll+focus behavior stays consistent.
    // Uses the standard primary button style for hierarchy consistency.
    const ctaBlock = `
                        <div class="reviews-cta">
                            <p class="reviews-cta-headline">Ready to experience it yourself?</p>
                            <a href="#property-availability" class="btn btn-primary reviews-cta-btn" onclick="scrollToPropertyCalendar(event)">Check Availability</a>
                        </div>`;

    // Privacy / anonymization disclosure — retained hook for future use, but
    // as of the 2026-07-06 review section rebuild, NO property sets it: TW2111
    // uses hybrid first-name-only attribution per-platform (see MASTER §23),
    // and MS811 uses legacy names. If pseudonymous authors are reintroduced,
    // set `reviewsPrivacyNote` on the property and this block will render.
    const privacyNote = property && typeof property.reviewsPrivacyNote === 'string' && property.reviewsPrivacyNote.trim()
        ? `<p class="reviews-privacy-note">${escapeHtml(property.reviewsPrivacyNote.trim())}</p>`
        : '';

    const expandBlock = hasMoreReviews ? `
                        <div class="description-full reviews-more-panel" style="display: none;">
                            <div class="review-list">
                                ${restReviews.map((r, i) => renderReviewListItem(r, previewCount + i)).join('')}
                            </div>
                        </div>
                        <button type="button" class="read-more-btn reviews-expand-btn" onclick="toggleDescription(this)"
                            data-read-more="${moreLabel.replace(/"/g, '&quot;')}"
                            data-show-less="${lessLabel.replace(/"/g, '&quot;')}"
                            aria-expanded="false">
                            <span class="read-more-text">${moreLabel}</span>
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                                <polyline points="6 9 12 15 18 9"></polyline>
                            </svg>
                        </button>` : '';

    return `
        <div class="reviews-section" id="property-reviews">
            <div class="container">
                <div class="description-section reviews-group-section">
                    <div class="section-header reviews-group-header">
                        <div class="reviews-group-header-main">
                            <div class="section-icon" aria-hidden="true">
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                                    <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon>
                                </svg>
                            </div>
                            <h2 class="reviews-group-title">What Our Guests Are Saying</h2>
                        </div>
                        ${aggregateBlock}
                    </div>
                    <div class="section-content reviews-group-content">
                        ${privacyNote}
                        ${lovedForBlock}
                        ${featuredBlock}
                        <div class="description-preview">
                            <div class="review-list">
                                ${previewReviews.map((r, i) => renderReviewListItem(r, i)).join('')}
                            </div>
                        </div>
                        ${expandBlock}
                        ${ctaBlock}
                    </div>
                </div>
            </div>
        </div>
    `;
}

function renderStars(rating) {
    let starsHTML = '';
    for (let i = 0; i < 5; i++) {
        if (i < rating) {
            starsHTML += `
                <svg width="16" height="16" viewBox="0 0 24 24" fill="#F59E0B" stroke="#F59E0B" stroke-width="2">
                    <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon>
                </svg>
            `;
        } else {
            starsHTML += `
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#E5E7EB" stroke-width="2">
                    <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon>
                </svg>
            `;
        }
    }
    return starsHTML;
}

// ==========================================
// Home page — map with pins for all properties that have coordinates
// ==========================================
let homeLocationsMapInstance = null;

function initHomeLocationsMap() {
    const el = document.getElementById('home-locations-map');
    if (!el || typeof L === 'undefined') return;

    const points = PROPERTIES.filter(
        p => p.coordinates && typeof p.coordinates.lat === 'number' && typeof p.coordinates.lng === 'number'
    ).map(p => ({
        lat: p.coordinates.lat,
        lng: p.coordinates.lng,
        title: p.title,
        location: p.location
    }));

    if (points.length === 0) {
        el.removeAttribute('role');
        el.textContent = '';
        return;
    }

    const map = L.map(el, { scrollWheelZoom: true });
    homeLocationsMapInstance = map;
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
        maxZoom: 19
    }).addTo(map);
    patchLeafletTileAlts(map);

    const latLngs = [];
    points.forEach(pt => {
        const ll = [pt.lat, pt.lng];
        latLngs.push(ll);
        L.marker(ll).addTo(map).bindPopup(
            `<strong>${pt.title}</strong><br><span class="leaflet-popup-location">${pt.location}</span>`
        );
    });

    if (latLngs.length === 1) {
        map.setView(latLngs[0], 12);
    } else {
        map.fitBounds(L.latLngBounds(latLngs), { padding: [52, 52], maxZoom: 10 });
    }

    setTimeout(() => map.invalidateSize(), 100);
}

function refreshHomeLocationsMapSize() {
    if (homeLocationsMapInstance) {
        setTimeout(() => homeLocationsMapInstance.invalidateSize(), 150);
    }
}

// ==========================================
// Initialization
// ==========================================
/** Homepage Organization + WebSite + ItemList JSON-LD (listing URLs are the static listing-<id>.html canonicals). */
function buildHomepageSchema() {
    if (typeof SITE_BASE_URL !== 'string' || !SITE_BASE_URL.trim()) return null;
    const base = SITE_BASE_URL.replace(/\/$/, '');
    const contact = getSiteContact();
    const org = {
        '@type': 'Organization',
        '@id': `${base}/#organization`,
        name: SEO_CONFIG.siteName,
        url: `${base}/`,
        logo: { '@type': 'ImageObject', url: `${base}/favicon.svg` },
        description: 'Luxury owner-hosted beachfront vacation homes on Florida’s Gulf Coast — Panama City Beach and Destin. Direct beach access, Gulf views, resort amenities, and direct-booking savings.',
        sameAs: ORGANIZATION_SAME_AS,
        areaServed: [
            { '@type': 'City', name: 'Panama City Beach', containedInPlace: { '@type': 'State', name: 'Florida' } },
            { '@type': 'City', name: 'Miramar Beach', containedInPlace: { '@type': 'State', name: 'Florida' } }
        ]
    };
    if (contact.email) org.email = contact.email;
    if (contact.phoneTel) org.telephone = contact.phoneTel;
    const website = {
        '@type': 'WebSite',
        '@id': `${base}/#website`,
        name: SEO_CONFIG.siteName,
        url: `${base}/`,
        description: SEO_CONFIG.defaultDescription,
        inLanguage: 'en-US',
        publisher: { '@id': `${base}/#organization` }
    };
    const itemList = {
        '@type': 'ItemList',
        name: 'Florida Gulf Coast vacation rentals',
        numberOfItems: PROPERTIES.length,
        itemListElement: PROPERTIES.map((p, i) => ({
            '@type': 'ListItem',
            position: i + 1,
            name: p.title,
            url: getListingCanonicalUrl(p.id)
        }))
    };
    return {
        '@context': 'https://schema.org',
        '@graph': [org, website, itemList]
    };
}

function refreshHomepageJsonLd() {
    const el = document.getElementById('site-schema-jsonld');
    if (!el) return;
    const data = buildHomepageSchema();
    if (data) {
        el.textContent = JSON.stringify(data, null, 4);
    }
}

/** Keep canonical, Open Graph URL, and homepage JSON-LD aligned with config.js SITE_BASE_URL. */
function syncSiteMetaFromBaseUrl() {
    if (typeof SITE_BASE_URL !== 'string' || !SITE_BASE_URL.trim()) return;
    const base = SITE_BASE_URL.replace(/\/$/, '');
    const lid = getListingIdFromUrl();
    const isListing = lid != null && typeof PROPERTIES !== 'undefined' && PROPERTIES.some(p => p.id === lid);
    if (!isListing) {
        const canonical = document.querySelector('link[rel="canonical"]');
        if (canonical) canonical.setAttribute('href', `${base}/`);
        const ogUrl = document.querySelector('meta[property="og:url"]');
        if (ogUrl) ogUrl.setAttribute('content', `${base}/`);
    }
    refreshHomepageJsonLd();
}

document.addEventListener('DOMContentLoaded', () => {
    void (async () => {
        syncSiteMetaFromBaseUrl();
        const lid = getListingIdFromUrl();
        if (lid != null && PROPERTIES.some(p => p.id === lid)) {
            // Normalize legacy ?listing=X URLs (and fallback redirects from
            // listing-X.html → /?listing=X) to the clean canonical path so
            // copy-paste and bookmarks match the social-share canonical URL.
            const expectedPath = getListingRelativePath(lid);
            if (window.location.pathname !== expectedPath) {
                history.replaceState({ listing: lid }, '', expectedPath);
            }
            await navigateToProperty(lid, { skipHistory: true });
        } else {
            setCanonicalAndSocial(null);
        }
        renderPropertyListings();
        renderHomepageReviews();
        initHomeLocationsMap();
        // Deep-link support for the site-wide `Inquire` header CTA. Static pages (privacy.html,
        // terms.html, 404.html, gear.html) have no JS access to showContactModal(), so their
        // Inquire button links to `index.html?inquire=1` and we open the modal here on load.
        // Also strip the param so the URL stays clean and doesn't re-trigger on refresh.
        try {
            const params = new URLSearchParams(window.location.search);
            if (params.get('inquire') === '1') {
                params.delete('inquire');
                const q = params.toString();
                const cleanUrl = window.location.pathname + (q ? `?${q}` : '') + window.location.hash;
                history.replaceState(history.state, '', cleanUrl);
                if (typeof showContactModal === 'function') {
                    setTimeout(() => showContactModal(), 100);
                }
            }
        } catch (_) { /* URL API unavailable — no-op */ }
    })();
});

// Keyboard a11y: Esc closes topmost modal/menu; Tab traps focus inside open dialog.
document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
        const contactModal = document.querySelector('.contact-modal-overlay');
        if (contactModal) { closeContactModal(); return; }
        const lightbox = document.getElementById('lightbox');
        if (lightbox && lightbox.classList.contains('active')) { closeLightbox(); return; }
        const navLinks = document.getElementById('primary-nav') || document.querySelector('.nav-links');
        if (navLinks && navLinks.classList.contains('active')) { closeMobileMenu(); return; }
    }
    if (event.key === 'Tab') {
        const contactModal = document.querySelector('.contact-modal-overlay');
        if (contactModal) trapFocusWithin(contactModal, event);
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        const lightbox = document.getElementById('lightbox');
        if (lightbox && lightbox.classList.contains('active')) {
            event.preventDefault();
            if (event.key === 'ArrowLeft') lightboxPrev();
            else lightboxNext();
        }
    }
});

document.addEventListener('click', (event) => {
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    if (!target.closest('a[href^="mailto:"]')) return;
    trackMetaContact();
});

window.addEventListener('popstate', () => {
    const lid = getListingIdFromUrl();
    void (async () => {
        if (lid != null && PROPERTIES.some(p => p.id === lid)) {
            await navigateToProperty(lid, { skipHistory: true });
        } else {
            navigateHome(null, { skipHistory: true });
        }
        trackMetaPageView();
    })();
});
