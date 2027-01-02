# GeoSpoof User Guide

Quick guide to using GeoSpoof to spoof your browser's geolocation and protect against IP leaks.

## Quick Start

1. **Set Your Location**
   - Search for a city, enter coordinates manually, or use "Sync with VPN" to auto-detect your VPN exit region
   - Click a search result to set location

2. **Enable Protection**
   - Toggle "Location Protection" ON
   - Toggle "WebRTC Protection" ON (recommended)

3. **Verify It Works**
   - Click test links in the extension (Geolocation, Timezone, IP Leak)
   - Refresh any open tabs to apply protection

## Features

### Location Spoofing

Overrides your browser's geolocation to show a fake location. Works on any website that requests your location.

### VPN Sync

Detects your current public IP and automatically sets your spoofed location to match your VPN exit region. Enable the "Sync with VPN" toggle, then tap "Sync Now".

> Note: VPN sync uses third-party IP geolocation services. If your VPN's threat protection blocks IP lookup domains, sync may fail — disable it temporarily if needed.

### WebRTC Protection

Prevents websites from detecting your real IP address through WebRTC, even when using a VPN. While it's on, video and voice calls in websites won't connect, because the page's WebRTC connections gather no addresses; turn it off for a call. It doesn't hide your IP address from the website itself: a VPN does that. The ⓘ beside the switch says the same.

### Timezone Spoofing

Automatically adjusts your browser's timezone to match your spoofed location for consistency.

<a id="instant-timezone-protection"></a>

#### Instant timezone protection

GeoSpoof's settings reach a page just after it starts loading. Without help, a site that reads your timezone in that moment would get your real one. **Instant timezone protection** puts your spoofed timezone, Reported Language and WebRTC Protection in place before the page's first script runs, in the page and in the frames inside it, including `data:` and sandboxed frames. It works on Firefox, Chrome and Safari, it's on by default, and it needs no extra permission. On Firefox you can turn it off in **Settings (the ⚙ gear in the popup header)** under **Advanced**. In Safari, the first page you load after changing something in the GeoSpoof app can get the previous values for a moment.

Some pages still get the values a moment later, and behave as they would with it off: mostly when you use Filters or per-site locations, in tabs that were already open when you installed or updated GeoSpoof (reload them), and on Chrome in frames a page creates in the first second after an update.

**Large site lists (Firefox).** If your [Filters](#site-filters) or per-site locations use site groups or lists, Firefox keeps their domains in memory for every site you have open, about 0.5 KB per domain per site. Above 30,000 domains the setting says what it costs, and you can turn it off. GeoSpoof covers up to 500,000 domains this way; past that, some or all sites get your timezone a moment after they start loading, and the setting says so. On Chrome, pages that site groups or lists decide get the values a moment later.

<a id="location-precision"></a>

### Randomize location

Sites can be given a random point near the location you chose instead of the location itself. In **Settings (the ⚙ gear in the popup header) → Randomize location**, the row shows what's set: **Off**, a distance such as **2 km**, or a distance and how often it changes, such as **2 km · Hourly**. Click it to open the **Randomize location** screen, which has two parts.

**Distance.** **Off (exact)** (the default) reports the location itself. **Within 100 m**, **200 m**, **500 m**, **1 km**, **2 km**, **5 km** and **10 km** report a random point inside that radius instead. The point is drawn around the location you chose in GeoSpoof, never around your real location. The location you chose is never changed; only what sites see moves. Distances are shown in feet and miles when your computer's time zone is in the United States, Liberia or Myanmar (Within 330 ft up to Within 6.2 mi), and in metres and kilometres elsewhere. The setting itself is always the metric distance. A setting saved by an earlier version keeps its distance; Within 0.5 km is now shown as Within 500 m.

**New point.** When Distance isn't Off, **Pick a new point** sets how often a new random point is drawn in the same radius:

- **Never** (default): the same point until you change the location or the distance.
- **Each browser session**: a new point each time a session starts.
- **Every hour**: a new point about once an hour.
- **Every day**: a new point about once a day.

Earlier versions called this setting **Location Precision**, with the options **Exact**, **Street (~0.5 km)**, **Neighborhood (~2 km)**, and **City (~10 km)**. The settings carry over unchanged.

**What a session is.** On Chrome, Edge, Brave, and Firefox, a session lasts until the browser restarts. Updating or reloading GeoSpoof, or disabling and re-enabling it in the browser's extension settings, also starts a new one. On Safari, a session is expected to last until Safari quits (on iPhone and iPad, until iOS closes Safari). This hasn't been verified yet.

**Every hour and Every day.** The new point arrives about once an hour or once a day, at a time specific to your install rather than on the hour. It can arrive late after your computer sleeps, but never early. No points are drawn while the browser is closed; when it starts, the current hour or day applies. The point can change while a page is open, and every frame in a tab moves together.

**The trade-off.** A site that collects several points around the same center can average them, and the error shrinks roughly as radius ÷ √n for n points. For example, 24 hourly points at 2 km narrow down to about 400 m. A point that never changes is one stable value a site can recognize across visits; picking new points avoids that, at the cost of giving sites more samples to average.

**Timezone.** The timezone follows the location you chose, not the drawn point. Near a timezone border, the reported point can sit on the other side of the line.

**Safari.** A Distance other than Off, and **Pick a new point**, are part of GeoSpoof Pro on iPhone, iPad, and Mac. Without Pro, the **Randomize location** row shows **Off** with a 🔒 and doesn't open. The GeoSpoof app has the same settings, and they stay in step between the app and Safari: a change in one shows up in the other the next time you use it. Without Pro, sites get **the exact location you chose** whatever **Pick a new point** is set to.

**Known limits.**

- A new point can arrive late (sleep, browser alarm scheduling), never early.
- A frame that loads at the exact moment a new point is picked can keep the previous point until the next settings change or a reload.
- On Firefox with Instant timezone protection, a page that starts loading at that moment can briefly see the previous point before the current one arrives.
- Tabs left open across a GeoSpoof update or reload keep their old point until you reload them.
- Picking new points more often gives sites more samples to average (see above). It reduces one tracking signal, not all of them.

**Planned.** An **Every page load** option is planned for a later release.

<a id="site-filters"></a>

### Sites: where GeoSpoof works

Control which sites GeoSpoof spoofs on. On the **Sites** tab (called **Filters** before this version), under **Site rules**, open **Filters**. Under **Filter mode**, choose **All sites** (the default), **Allowlist** or **Denylist**. The sentence under the choice says what it does: GeoSpoof works on every site, only on sites in the Allowlist, or on every site except those in the Denylist.

**This site**, at the top of the tab, shows the site you're on (without `www.`) and what it gets: the location it sees, or **Off** when GeoSpoof isn't working there. In Allowlist or Denylist mode, a button under it makes the one list change that turns the site on or off, such as **Add to Allowlist** or **Remove from Denylist**. When a broader entry such as `*.ru` decides instead, the card names it ("Covered by \*.ru") and offers no button, because changing the site's own entry wouldn't change anything. Right after a removal, the same button puts the entry back exactly as it was. When Location Protection is off, the card shows **Off** with **Turn On Location Protection**, which turns it on without leaving the Sites tab. When no location is set, it shows **Not set** with **Set Location**, which opens the Main tab's city search.

The **Site rules** card on the Sites tab has two rows: **Filters**, which shows the current mode (**All sites**, **Allowlist · 4**, or **⚠ Empty · Off on every site** for an empty Allowlist), and **Per-site locations**, with how many there are. On the Filters screen, in Allowlist or Denylist mode, the list comes under the choice; in All sites mode there's only the choice. **＋ Add twitch.tv** adds the site you're on, without `www.`, so it also covers `www.twitch.tv` and the site's other subdomains. When the site is already listed, the screen says so instead. Below it, one field takes everything else: type a pattern like `example.com`, `*.ru`, `localhost:3000` or `site.com/app/*` and press Enter or **Add**. **What can I add?** at the bottom of the screen lists every form, and the [Site Filters reference](SITE_FILTERS.md) has the full pattern language: wildcards, ports, paths, and the rules to watch for.

The field's placeholder reads **Site or site group, e.g. twitch.tv**. Click into the empty field to see **Add twitch.tv** for the site you're on, when it isn't on the list yet, and **Browse all site groups…**. Nothing is picked until you click a suggestion or use the arrow keys, so pressing Enter in the empty field does nothing. As you type, suggestions under the field offer other readings of what you typed. Press Enter to add exactly what you typed, or pick a suggestion with the arrow keys or a click. They also offer:

- **Exact address only** — `=mail.example.com` matches that address and none of its subdomains.
- **Site group** — pick a service such as Google, Netflix or OpenAI, or a region such as **China sites**, and one entry covers every domain it uses. Matching groups show as you type, and **Browse all site groups…** lists them all. The groups come from the v2fly lists that proxy tools call `geosite`, about 1,500 of them, and GeoSpoof keeps them up to date about once a week while you use one. **Update now** under **What can I add?** checks right away.
- **List from a link** — paste an `https://` link to a domain list you already use for your proxy (plain, v2fly, Clash or mihomo format). GeoSpoof downloads it and refreshes it weekly.

If you close the popup halfway through an entry, the screen and what you typed come back when you reopen it on the same site, as long as the browser stays open.

Groups and lists are matched on your device and decide per tab, from the site in the address bar. See [Site groups](SITE_FILTERS.md#site-groups) and [Lists from a link](SITE_FILTERS.md#lists-from-a-link) for tags, skipped rules, limits and what each request sends.

### Per-site locations

Give specific sites their own location while every other site keeps your **main location** (the one you set on the Main tab), if you've set one. For example, `twitch.tv` can see Mexico City and `chatgpt.com` can see Dublin, while everything else sees Tokyo.

**What it changes, and what it doesn't.** A site's own location changes what that site's pages can read from your browser: the location they get if they ask for it, the time zone in dates and clocks, and the language if **Reported Language** is set to **Match my location**. It doesn't change your IP address, your account details, or where you legally live, and those are what services usually use for ads, prices, and which terms apply to you. So giving a site its own location won't, by itself, remove ads that are decided by your IP, and it won't change how a service classifies your account. For the most consistent result, pair it with a VPN exit in the same place.

**Filter mode still decides where GeoSpoof is on.** The All sites / Allowlist / Denylist choice and per-site locations are two separate settings. The choice decides whether GeoSpoof runs on a site at all; per-site locations only decide which location it reports there. If the Allowlist or Denylist keeps GeoSpoof off for a site, its own location doesn't apply: the Per-site locations screen marks it **Not used · Off in Sites**, and the editor tells you.

**One location, several sites.** A service often spans more than one domain. ChatGPT, for example, can send you through `openai.com` to sign in, so list both, `chatgpt.com, openai.com`, under one location. Then the same company sees one location throughout. On Firefox and Chrome, a [site group](SITE_FILTERS.md#site-groups) does this for you: `geosite:openai` covers every OpenAI domain as one entry.

**When several match, the most specific wins.** A site you typed beats a site group, an exact address beats `*.example.com`, which beats `example.com`, and a smaller group beats a bigger one. So with `geosite:youtube` in Paris and `geosite:google` in Berlin, YouTube is in Paris and other Google sites are in Berlin. The [precedence rules](SITE_FILTERS.md#per-site-locations) have the details.

**Embedded content goes with the page.** Content inside a page, such as embedded videos and sign-in frames, sees that page's location wherever GeoSpoof can reach it. [Known Limitations](API.md#known-limitations) lists the exceptions. A Twitch player embedded on another site gets that other site's location.

**Trackers that work across sites.** A tracker embedded on many sites may notice your time zone changing from site to site while your IP address stays the same. Picking per-site locations in the same time zone as your main location avoids this.

**Availability.** Free on Firefox and Chrome. On Safari for iPhone, iPad, and Mac, per-site locations are part of GeoSpoof Pro.

## How to Use

### Setting a Location

**Option 1: Search for a City**

1. Type a city name in the search box
2. Click a result from the dropdown
3. Wait for "Setting location..." to complete

**Option 2: Enter Coordinates**

1. Click "Enter Coordinates" tab
2. Enter latitude (-90 to 90) and longitude (-180 to 180)
3. Click "Set Location"

**Option 3: Sync with VPN**

1. Enable the "Sync with VPN" toggle
2. Click "Sync Now"
3. Your location will be set to match your VPN exit region

### Giving a Site Its Own Location

1. Open the site, then open GeoSpoof and go to the **Sites** tab.
2. Click the site's row on the **This site** card (it shows the location the site gets now, with a ›). Or open **Per-site locations** and click **＋ Set a location for twitch.tv**, which names the site you're on unless it already has one. The **Sites** field starts with the current site (without `www.`) as a chip. Add more sites in the field under it, one at a time or separated by commas. Its suggestions work as on the list screens; clicking into it while empty offers the site you're on when the location doesn't have it yet. **What can I add?**, right under the field, lists the forms it takes: a site with its subdomains (`example.com`), subdomains only (`*.example.com`, `*.ru`), a port (`localhost:3000`), international names, and several sites separated by commas, plus exact addresses, site groups and lists from a link. Paths such as `site.com/app/*` aren't accepted here, because a per-site location covers whole sites. One location can have up to 10 entries.
3. Under **Location**, search for a place, or pick one of your **Favorites** listed under the field. The place you pick shows in the field; its ✕ clears it. **Save** works once the location has a site and a place.
4. Reload the site's open pages so every page picks up the change.

Back on the Main tab, a short line under your location shows it while you're on that site, for example `On twitch.tv: Mexico City`, with **Edit**, and **Use main location** when you have a main location set, the rule is just for this site (such as `twitch.tv`), and removing it puts the site back on your main location. A broader rule, like `*.ru` or a parent domain, would change other sites too, an overlapping rule could keep another location here, and with no main location set the site would end up with no location at all, so in those cases the line offers only **Edit**. Sites without their own location show nothing extra. **Edit** opens the editor, and **‹ Main** at its top takes you back. On the Sites tab, the **This site** card shows **Per-site location** under the place while the site uses its own location. The **Per-site locations** screen lists them all: click one to edit it, or to remove it with **Remove location** at the bottom of the editor. The **Details** tab shows a site's own location, under **On this site**, only on a site that has one.

If the Allowlist or Denylist keeps GeoSpoof off for one of a location's sites, its row on the Per-site locations screen is marked **⚠ Not used · Off in Sites** (or **Used on some pages only** when the list covers only some of its pages). The editor shows the same mark, with the one-click list change the This site card offers, such as **Add to Allowlist** or **Remove from Denylist**.

Per-site locations work without a main location. Other sites then aren't spoofed, and the Main tab shows the usual **Protection enabled but no location set** warning on them.

### Enabling Protection

**Location Protection**: Spoofs your geolocation API
**WebRTC Protection**: Prevents IP leaks through WebRTC

Both toggles work independently - you can enable one or both.

### Checking Status

**Badge Icon**:

- Green ✓ = Protection active
- Orange ! = Page needs refresh
- Gray (empty) = Protection disabled

**Details Tab**: Click "Details" to see exactly what's being spoofed (coordinates, timezone, APIs).

## Testing Your Protection

Use the built-in test links at the bottom of the extension:

- **Geolocation**: Verify your spoofed location coordinates
- **Timezone**: Check your spoofed timezone and date/time formatting
- **IP Leak**: Check for WebRTC IP leaks

## Important Notes

⚠️ **Refresh Required**: After enabling protection or changing location, refresh any open tabs for changes to take effect.

⚠️ **VPN Recommended**: This extension spoofs browser data only. For full privacy, use a VPN that matches your spoofed location.

⚠️ **Language/Locale Spoofing Is Opt-In**: By default GeoSpoof leaves your language alone, so a site can still notice that your browser reports `en-US` while your location says Paris. **Reported Language** closes that gap — turn it on in **Settings (the ⚙ gear in the popup header) → Reported Language** and pick either "Match my location" or a specific language. It moves `navigator.language`, every `Intl` format, and the `Accept-Language` header together, so they can't contradict each other.

It stays off unless you turn it on, because it visibly changes browsing: many sites will switch language outright, and the language you pick is sent with every request. Free on Firefox and Chrome; part of GeoSpoof Pro on Safari. This is separate from the **Language** setting, which only changes GeoSpoof's own interface and is never sent to websites. See [Reported Language](../README.md#reported-language-opt-in) for the full list of what it covers and what it can't.

⚠️ **Terms of Service**: Using location spoofing may violate the terms of service of some websites, particularly streaming services. Use responsibly and at your own risk.

## Languages

GeoSpoof is available in 14 languages: English, German, Spanish, French, Indonesian, Japanese, Dutch, Portuguese (Brazil), Russian, Swedish, Ukrainian, Vietnamese, Simplified Chinese, and Traditional Chinese (Taiwan).

Both the browser extension popup and the Safari app for iPhone, iPad, and Mac are translated. Everything except English is machine-translated and awaiting review by native speakers, so you may hit the occasional awkward phrase — corrections are very welcome, either as a GitHub issue or through TestFlight feedback.

**To change the language of the Safari app**, use the system setting rather than anything inside GeoSpoof:

- **iPhone / iPad** — Settings › Apps › GeoSpoof › Language
- **Mac** — System Settings › General › Language & Region › Applications, then add GeoSpoof and pick a language

There is deliberately no language picker inside the app. iOS and macOS already provide a per-app one, and using the system setting means GeoSpoof behaves like every other app on your device.

**To change the language of the extension popup**, use the picker in the popup's Settings view (the ⚙ gear in the popup header). Browsers don't offer a per-extension language setting, which is why the popup has its own.

Two things are worth keeping separate:

- **The app's language** is the one described above — what _you_ read.
- **Reported Language** is a different feature entirely. It changes the language _websites_ think you speak, to match a spoofed location. Turning it on does not change GeoSpoof's own language, and changing GeoSpoof's language does not change what websites see.

## Safari Permissions FAQ

When you enable GeoSpoof in Safari, you'll see a prompt warning that the extension can "read and alter webpages" and "see your browsing history," possibly including "passwords, phone numbers, and credit cards." This is alarming the first time you see it. Here's what's actually going on.

<p align="center">
  <img src="../assets/store-listings/github/safari-permissions.png" alt="Safari permission prompt shown when enabling GeoSpoof, warning that the extension can read and alter webpages" width="480" />
</p>

**Why does Safari say GeoSpoof can read and alter webpages?**
Because GeoSpoof runs on every website to override the location, timezone, and date APIs before each page loads. Safari shows this same standard warning for _any_ extension that works across all sites — ad blockers, password managers, dark-mode tools. The websites Safari names in the prompt are just the tabs you have open right now; GeoSpoof has no special interest in them.

**Does GeoSpoof actually read my pages, passwords, or browsing history?**
No. GeoSpoof never reads form fields, passwords, page text, or your history, and it never sends any of that anywhere. Its script only replaces the values returned by the Geolocation, `Date`, `Intl`, and Temporal APIs. It's open source, so you can verify this: https://github.com/GeoSpoof/geospoof

**Does it send any data to the developer?**
No. The only outbound requests are the optional city-search and VPN-sync lookups, and only when you actively use those features. See [PRIVACY_POLICY.md](../PRIVACY_POLICY.md) for the full breakdown.

**Which permission option should I choose?**

- **Allow for One Day** — best for trying it out; access expires automatically.
- **Always Allow on Every Website** — most convenient for location protection everywhere.
- **Allow on specific websites** — grant per-site if you only want spoofing on certain sites.
- **Deny** — GeoSpoof won't run on that site and can't spoof your location there.

**How do I restrict or revoke access later?**
Open **Safari → Settings → Extensions → GeoSpoof** (or the **AA** menu in the address bar on iOS/iPadOS) and adjust which sites are allowed. Changing this never deletes your settings — it only controls where spoofing runs.

**Why not request fewer permissions?**
Spoofing your location only works if the extension can run on the sites you visit. There's no narrower permission that still lets GeoSpoof override location site-wide, so broad website access is required for the core feature to work at all.

## Troubleshooting

**Protection not working?**

- Refresh the page after enabling protection
- Check that the badge shows green ✓
- Try the test links to verify

**Search not finding cities?**

- Make sure you're typing at least 3 characters
- Try a more specific search (e.g., "London UK" instead of "London")
- Use coordinates if search fails

**Extension not loading?**

- Refresh the page after enabling protection
- Close and reopen the extension popup
- Restart the browser if issues persist
- **Safari**: Make sure the extension is enabled in Settings → Safari → Extensions → GeoSpoof → Allow

## Privacy

- No data collection or tracking
- All settings stored locally in your browser
- Geocoding uses public APIs (OpenStreetMap Nominatim)
- Timezone resolution uses offline boundary data (browser-geo-tz)

## Support

Found this useful? [Buy me a coffee ☕](https://buymeacoffee.com/sgro)

Report issues on [GitHub](https://github.com/GeoSpoof/geospoof)
