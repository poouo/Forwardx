# Changelog

[简体中文](CHANGELOG.md) | [English](CHANGELOG.en.md)

## [2.3.316] - 2027-01-01

### Version

- Panel `2.3.316`; Android / iOS remain `2.4.29`, Agent `2.2.223`, ForwardX FXP runtime `2.2.127`. This patch only fixes release pipeline tests and has no product behavior changes. No additional Agent or mobile updates are required.

### Build and tests

- Fixed the service cleanup test for Linux release environments. Its stubs no longer define dotted or hyphenated shell functions that dash rejects; executable stubs are injected through a temporary `PATH` so Ubuntu CI and local runs behave consistently.
- Updated the host heartbeat traffic-shutdown assertion to match the current implementation, where only non-platform Agents advertise support.

## [2.3.315] - 2027-01-01

### Upgrade notes

- Panel `2.3.315`, Android / iOS `2.4.29`, Agent `2.2.223`, ForwardX FXP runtime `2.2.127`. Back up the database before upgrading. Update the nodes and mobile apps as well.
- Existing tunnel credentials, ports and enabled states are preserved. Only tunnels missing credentials receive a new random secret. Keep entries, relays and exits online together where possible. Older nodes may briefly reconnect during the switch. Offline nodes sync when they return.
- The Mimic cache distributes only artifacts signed by a trusted builder. Previously installed modules keep running. Unsigned cache entries are ignored. Without signing, the installer falls back to distribution packages or a local build. See the [configuration guide](https://github.com/poouo/Forwardx/blob/main/docs/guide/rules.md).

### Windows Agent and forwarding

- Windows x64 and ARM64 bundles include service installation and a graphical configuration utility for enrollment, service management, update checks and opening the download page.
- Windows supports TCP and UDP forwarding, monitoring and probes. Mixed Windows and Linux tunnels support GOST and ForwardX V1/V2/V3, reverse connections, multiple hops and load balancing across exits. Windows does not yet support Mimic, Nginx Stream, standalone forwarding chains or Linux kernel tools. See the [Agent guide](https://github.com/poouo/Forwardx/blob/main/docs/guide/agent.md).
- Administrators can cap connections and concurrent source IPs per rule alongside account limits. Upgrade the entry Agent before using these settings.

### Security and billing

- Updated native mobile dependencies and isolated external ticket links. Updated server request parsing while preserving normal gzip support.
- Checkout and settlement validate currencies and precision. Wallet payments for paid plans require CNY. Configured PayPal conversion remains available. Completed orders are unchanged. Confirmed payments with mismatched currencies require administrator reconciliation.
- Calendar billing preserves the original day and time in Beijing time. Short months use the last day, then billing returns to the original day. Existing expiry dates, custom reset days and one-time quotas are preserved.

### Reliability and installation

- Batched SQLite probe history reads and improved host deletion and upgrade scheduling to reduce stalls. Core requests can bypass the app registry.
- Improved OpenWrt startup and recovery. Service cleanup skips empty operations and batches systemd reloads while still removing stale files and dangling links. The China region whitelist plugin `0.7.2` fixes a service shutdown hang.
- Docker images reuse panel and app packages from the same release. The official marketplace can fall back to verified local packages on download failure or a build mismatch.

### Forwarding chains

- Chains can reuse existing exit groups. TCP connections and UDP sessions follow the group's balancing policy. Entry groups can connect directly or through relays. Probes cover parallel paths, and speed tests can select an exit. Existing single-exit chains keep their configuration.
- Upgrade the panel and the Linux Agents immediately upstream of the exit group before enabling this option.

### User permissions

- Email and Google sign-ups now both enable forwarding by default. Linking Google or signing in again preserves existing permissions.
- Fixed a bug that could revoke forwarding on the next permission check after an administrator enabled it during account creation.

## [2.3.314] - 2026-12-29

### Host monitoring

- Fixed host metric cleanup taking many minutes on MySQL, occupying CPU and blocking new host metric inserts. Cleanup no longer runs per-row correlated subqueries to find each host latest sample and check whether the host exists. Each pass now resolves the latest sample IDs to keep for existing hosts once, then deletes in bounded batches ordered by the time index.
- Added a `(recordedAt, id)` index on `host_metrics` and removed the id tie-breaker from the cleanup selection ordering, avoiding a filesort over all expired rows. History cleanup jobs now use the maintenance query budget so a bounded DELETE that outlives the default 30-second request timeout is not disconnected on the client while MySQL keeps executing it, which previously caused another DELETE to stack every five minutes.
- The 72-hour retention window, keeping the latest sample of each existing host, and removing old rows for deleted hosts remain unchanged. No metric fields or UI behavior are removed or altered.

### Versions

- This release is panel `2.3.314`, Android / iOS remain `2.4.28`, Agent `2.2.222`, and ForwardX FXP runtime `2.2.126`. This is a panel-side cleanup and index fix; Agents and mobile clients do not need an upgrade and mobile clients receive the fix with their existing versions.
- Existing MySQL, PostgreSQL and SQLite databases automatically get the new `host_metrics` index on panel startup. Back up the database as usual before upgrading.
## [2.3.313] - 2026-12-29

Key changes since the previous release `2.3.312`:

### App center and lightweight mode

- Optional panel features are now eight separately packaged app modules: Plans & Billing, Online Payments, Affiliates, Support Tickets, Operations, Announcements, Network Tests, and Notifications & AI Assistant. Admins can download, install, enable, disable and uninstall them from the App Center. New installs use lightweight mode with only core features; upgrades keep previous features, menu preferences and business switches.
- The first-run setup wizard offers optional modules and defaults to the lightweight profile. Payments and Affiliates automatically include Plans & Billing as a dependency. A failed module download or verification does not block access to the dashboard; it can be retried from the App Center.
- App Center now has App Modules, Theme Management and Download Market sections. Besides the official GitHub market, up to 16 third-party markets can be added at once. Items can be filtered by source and searched, each item shows its source, the same item from different markets is listed separately, and removing a market does not uninstall installed content. The official `forwardx-market.json` and theme packages are published with each GitHub Release.
- Offline `.fxmod` installation, copyable download links and local offline sources are supported. Full compatibility bundles and Docker images keep offline modules; the lite bundle downloads selected modules from the matching GitHub Release on first setup. Module packages are verified for build version, size and SHA-256 before loading.
- If a module package is missing after a partial upgrade or file loss, the core panel still starts. Unavailable modules are hidden from the available list and sidebar, their routes report that the app is not installed, and App Center marks them for re-download. Core payment callbacks and historical order handling remain available.
- Sidebar menu visibility settings now follow module installation state: toggles are hidden for modules that are not installed, installing a module enables its menu by default, and a manual off choice is preserved. Existing installations without module state records keep their previous menu behavior.

### Theme management and official themes

- The six built-in color presets are consolidated into ForwardX Classic (Ink, Teal, Forest, Wisteria, Ember and Sakura). Upgrades preserve the active preset, background, uploaded images and installed themes; the previous background moves to the theme active during the upgrade.
- Theme Management in App Center can install, configure, apply, update and uninstall themes; ForwardX Classic cannot be uninstalled. Switching or uninstalling keeps theme settings and uploaded backgrounds, and reinstalling a theme with the same ID restores them.
- New official theme Lucent (浮光蝶影): an anime-inspired theme with a silver-haired girl and butterflies, translucent sidebar and light cards, floating motes and click butterfly effects (configurable or disabled in theme settings), with matching styles for hosts, rules, links, dashboard, operations, public monitor and login pages. Its wallpaper is a site-wide background only, not embedded in cards, and supports opacity, blur, replacement or removal.
- New official themes Tide (compact teal sidebar and adaptive host grid) and Iris (top navigation, wisteria cards and centered login page; horizontal desktop navigation, compact icons on tablets and a drawer on phones, with secondary items in More). Host cards now use adaptive width-based columns; the single-column layout and right-navigation option were removed. Top navigation preloads routes and removes click transition delay.
- Theme management, configuration, market and preview now use real page screenshots with zoom and 100% original-size viewing. Third-party themes can supply a `preview` image in `theme.json`.
- Fixed the collapsed Lucent sidebar offset and scrollbar spacing, and the butterfly animation snapping at the end.

### Payments

- USDT no longer exposes the payment gateway or redirects to a hosted checkout. Orders return only the receiving address, amount and other required fields, and the checkout shows the QR code or copyable address without a gateway link or gateway QR code. Legacy gateway orders that only return a checkout URL and no receiving address or exact amount can no longer be paid directly; create a new order or use a compatible gateway.
- Added global payment notifications: Channel errors alerts admins about configuration issues or failures during order creation, status queries, payment verification or crediting (at most once per channel and stage in five minutes); Receipt notifications are sent after successful balance top-ups, plan purchases or renewals (test orders excluded). Both switches are off by default and require Notifications & AI Assistant plus a configured notification channel.

### Forwarding and tunnels

- Fixed ForwardX forwarding rules that could keep forwarding after deletion, especially V1 tunnels sharing one process across rules, optimized V2 UDP and V3. Agents now support hot removal of one rule, closing its TCP/UDP listeners and existing connections. Failed removals retain the running record and retry instead of being reported as successful; old configurations or groups cannot restore deleted rules; heartbeats detect and clean historical leftovers; multi-entry tunnels require every entry to confirm removal.
- Fixed `invalid udp packet type` for TCP business in the V2 ForwardX UDP optimized obfuscation mode caused by stream-close frame validation.
- TCP reliable streams in this UDP optimized mode now use adaptive FEC, multipath across up to four UDP source ports, repair packets and dynamic MTU probing. Added a dynamic sliding window, congestion control and pacing based on acknowledged delivery rate and RTT, SACK, dynamic RTO, ACK coalescing, slow-reader flow control and retransmission protection for closing data. Redundancy is lower on clean links and full repair groups start sooner at high rate; pure UDP traffic also has lower FEC startup overhead on clean links.
- TCP streams use a new frame format and are not compatible with older versions. To use ForwardX UDP optimized obfuscation, update Agents and the FXP runtime on the entry, every relay and every exit together: Agent `2.2.222` or later and FXP runtime `2.2.126`.
- Agent and FXP now share protocol inspection for HTTP, TLS, SOCKS4/4a and SOCKS5; SOCKS blocking requires both the client handshake and server reply to match, reducing false positives on encrypted traffic. System Settings → forwarding protocols adds a Blocked Forward Targets list that matches exact destinations and ports for TCP, UDP and failover targets. New rules are rejected and affected running rules pause forwarding until the entry is removed. Unknown SS/SS2022 traffic cannot be identified automatically; do not list shared or normal-service endpoints.
- Fixed reverse-tunnel exit listener provisioning and Agent panel download verification. Reduced Agent memory use with pointer-backed queues, lazy service batching, streaming conntrack parsing and GC tuning.
- Improved rule list entry addresses: only the primary entry is shown, additional entries are summarized as `+N`, and the full list is available on hover.

### Other fixes and polish

- Fixed Google OAuth registrations being incorrectly granted forwarding permission. Google registration only verifies the email; forwarding access is granted by an administrator or subscription.
- Fixed truncated text in the Auto-reset traffic dropdown, completed English copy for App Center, themes and payment notifications, and unified input and label styling in some list and settings pages.

### Versions

- This release is panel `2.3.313`, Android / iOS `2.4.28`, Agent `2.2.222`, and ForwardX FXP runtime `2.2.126`.
- Standard Linux Agents and OpenWrt Agents share `2.2.222`. The OpenWrt LuCI code is unchanged in this release, but the GitHub Release rebuilds and uploads `forwardx-agent` and `luci-app-forwardx` `.ipk` packages containing the new Agent and FXP binaries (`2.2.222-10`, x86_64 and arm64). OpenWrt hosts still upgrade manually with the package matching their architecture; panel one-click upgrade does not apply.
- This release contains extensive frontend, App Center and theme changes, so Android / iOS move to `2.4.28`. The mobile apps bundle their frontend assets; update the app to use the new interface. Upgrading only the panel does not change the bundled pages of an installed app.
## [2.3.312] - 2026-12-24
### Payments

- Enabled USDT networks now appear as separate choices in plan checkout, wallet top-ups, subscription renewal and administrator test orders, such as USDT (TRON) and USDT (Polygon). Orders retain the selected network and show its warning during checkout.
- The development panel seeds simulated TRON and Polygon settings behind an `.invalid` gateway. Existing local payment settings are left untouched.

### OpenWrt

- Release OpenWrt Agent and LuCI `.ipk` packages. Bulk Agent upgrades skip OpenWrt hosts. The per-host upgrade dialog tells administrators to download the matching architecture package and upgrade it manually, and the server rejects accidental standard upgrade tasks.

### Versions

- This release is panel `2.3.312`, Android / iOS `2.4.27`, Agent `2.2.221`, and ForwardX FXP runtime `2.2.125`.

### Hosts and monitoring

- Host and probe-service deletion now clears history in small batches to avoid long transactions and heavy database load. Port-forward template repair is scoped to the target host, with supporting history and relationship indexes added.
- Nginx forwarding targets now validate IPs and domains before configuration generation, so a malformed target cannot invalidate the entire managed configuration. DNS resolution changes are refreshed for the forwarding target.

### Administration

- A manual administrator pause now remains in effect after a user buys or renews a plan. The user interface shows “Forwarding is unavailable. Contact the administrator.” New registrations start with forwarding enabled.
- User subscription management now consistently shows the user's email and removes the display-name or remark in parentheses.
- Agent Token management adds copyable enrollment keys and assigned Agent Tokens, with clearer new-host, OpenWrt plugin and connection recovery flows.
- Unified input focus styling across host, rule and tunnel forms, and improved bulk rule import/transfer and connection-mode badges.
- Plans can disable periodic traffic resets for one-time traffic packages. Repeated purchases during the active period add quota without extending expiry, and usage is cleared when the last one-time package expires.
- Administrators can enable wallet auto-renewal per plan. Users opt in from the subscription page, and the original purchase period is charged before expiry with idempotent handling and normal expiry when the balance is insufficient.

### ForwardX

- Fixed Agent installers swallowing Mimic, Nginx and Realm failures. The installer now prints the reason, lists incomplete components and returns a failure status while keeping the Agent service installed. Retry with `fwxm agent tools install <component>`.
- Agent heartbeats can restore online state promptly for the host bound to a trusted token. Installation IDs prevent different hosts sharing a batch token from taking over one another.
- ForwardX V2 now offers `ForwardX UDP optimized obfuscation`. It does not depend on WireGuard and reuses FXP UDP AES-GCM encryption, fragmentation and reassembly, replay protection, session limits, queue controls and multi-exit failover.
- The new UDP option uses adaptive Reed-Solomon FEC, incremental repairs, path selection across up to four source ports, per-path packet size probes and batching under load. TCP business traffic now shares the same UDP carrier through an ordered reliable byte stream with retransmission. Recovery adds bandwidth and CPU cost.
- High-rate UDP now keeps a larger bounded repair history and burst queue, and uses larger Linux per-socket buffers for `v2udp` only. It does not change sysctls or the V1 and WireGuard transports.
- The optimized UDP transport requires Agent `2.2.221` or later and the matching FXP runtime on every node and currently does not support reverse tunnels. V2 descriptions and port labels now cover both WireGuard and the independent UDP transport options.

## [2.3.311] - 2026-12-19

### Interface

- Smoothed desktop sidebar collapse and expansion with a decelerating curve and synchronized rail, workspace spacer and mobile slide timing.
- Sidebar labels now shrink and expand continuously, reducing icon jumps and layout flicker.
- Unified the host, rule and tunnel view switches, and improved responsive rule-form layout, field alignment and accessible labels. The topology view remains hidden.
- Simplified host-card upgrade status so upgrade details do not crowd the card. The Pearl theme sidebar indicator no longer produces odd shadows around rounded corners.

### Payments

- USDT collection now supports multiple configured networks, including TRON (TRC20), Ethereum (ERC20), BNB Smart Chain (BEP20), Polygon, Solana, Aptos and Plasma. Customers choose an enabled network at checkout, while older single-network configurations remain compatible.
- USDT direct checkout shows the gateway expiry, QR code, receiving address, exact token amount and copy actions. The transfer panel displays network-specific warnings, and order queries return the selected network, address and token amount.

### Forwarding and permissions

- Administrators can allow per-rule PROXY Protocol send overrides for GOST, Realm and supported tunnel resources. A rule can inherit the resource setting, disable sending, or select PROXY V1 or V2. Pure UDP, unsupported tunnel modes and unauthorized resources disable the option.
- PROXY Protocol overrides now synchronize across direct rules, forwarding-group members and tunnel runtime state. Stale rule snapshots no longer survive after the resource permission is disabled.
- Corrected traffic-billing authorization for chained and parallel forwarding-group members. A revoked member is blocked independently without incorrectly disabling usable parallel members. Permission writes are transactional, and affected Agents and tunnel endpoints are refreshed after a grant changes.

### Administration

- The user traffic and permission dialog no longer overwrites existing grants while data is loading. It submits only edited grant sets, blocks saves after a load failure and waits for all updates before closing.

- Versions are panel `2.3.311`, Android / iOS `2.4.27`, Agent `2.2.220`, and ForwardX FXP runtime `2.2.125`.

## [2.3.310] - 2026-12-16

### Before upgrading

- Back up the database and wait for batch jobs to finish. On first startup, the panel removes the retired `zeroCopy` columns from rules and forwarding groups and three `trafficPadding` columns from tunnels. Restore the matching database backup if you roll back the panel.
- FXP no longer falls back to the legacy handshake. Update the entry, relay and exit nodes of each ForwardX tunnel in the same maintenance window. Agents older than `2.2.187` or with unrecognized versions must upgrade before syncing new configurations.

### Hosts and monitoring

- Service Management → Settings offers raw data (default), lossless, lossy and deep compression. Service probes and host uptime share a 3–90 day retention setting, defaulting to 30 days. Browse history in 30-day pages or pick dates on mobile.
- All compression modes keep the latest 24 hours raw. Lossless archives preserve each report. Lossy and deep modes summarize stable periods every five minutes and preserve full detail for at least five minutes on each side of timeouts, packet loss, spikes and gaps. Deep compression groups up to four hours per block. Archiving and cleanup run in batches. Merged timestamps and deleted records cannot be recovered.
- Improved host list queries, entry health checks and batch Agent upgrades. Multi-entry upgrades can wait for the previous entry to recover. The panel shows version confirmation, pending actions and rule readiness. Service recovery reuses unchanged configurations and reduces redundant checks.

### Forwarding and operations

- Standard port forwarding with Realm, Socat, GOST or Nginx supports separate listener and upstream address families. Restricting the listener requires entry Agent `2.2.220` or later. Forwarding stops if the upstream has no matching address.
- Preview port conflicts per entry during batch edits. Try one rule first and continue after all entries confirm and pass their self-tests. Improved job deduplication, progress recovery and reporting of interrupted tasks.
- Filter traffic sources by entry, rule or IP family. DDNS now applies TTL-only changes and keeps automatic TTL for proxied Cloudflare records. Added missing English translations for streaming diagnostics.
- Split backup, integration and personalization settings into focused pages. Added tunnel diagnostics, rule self-tests and traffic map entry points, with mobile map pagination and clearer rule addresses.

### Subscriptions and interface

- Administrators can filter active subscriptions by exhausted account quota. My Subscriptions offers configured traffic add-ons when the quota runs out. Monthly plans can be assigned manually for one year.
- When removing or replacing plan resources, review the impact on existing rules before saving. Apply changes only to new subscriptions to preserve existing routes. Syncing subscribers does not migrate their rules automatically.
- Choose off, standard (default) or enhanced animations. Improved globe and flat maps and view selectors. The topology view remains hidden.

- Versions are panel `2.3.310`, Android / iOS `2.4.27`, Agent `2.2.220`, and ForwardX FXP runtime `2.2.125`.

## [2.3.309] - 2026-12-11

- Redesigned the globe views for hosts, links, and forwarding rules, with improved filtering, positioning, and route display. Speed-test charts update as measurements arrive.
- Refreshed the built-in avatars and preserved compatibility with saved avatar settings. The panel now shows version changelogs and improves notification and ticket attachment interactions.
- Improved recovery of Agent forwarding configuration and FXP exit health. Fixed edge cases in host port allowlists and multi-exit strategies.

- Streaming and AI checks distinguish reachable entry points, sign-in requirements, and confirmed availability. The dialog shows DNS classification, check time, egress IP, and probe version, and reports checks with no usable results.
- Agent sync requires encrypted responses and limits response size. Updated panels include the installer SHA-256 in upgrade instructions. Agent and panel installers verify release assets, and Agent upgrades attempt to restore the previous binaries, configuration, and service if startup fails.
- Fixed duplicate traffic accounting when the first member of a chained forwarding group is a tunnel. Metered billing uses consistent whole-GB rounding and records usage incurred after the balance runs out. Restoring metered access preserves plan traffic limits and expiry dates.
- Panel backups use a consistent snapshot by default. Database switching reports PostgreSQL sequence errors, and SQLite startup reports missing columns it could not add. Monthly host traffic resets update usage and the reset marker together. Renewal reminders use the China Standard Time calendar.
- Deleting an account requires transferring or deleting its owned hosts, tunnels, and related resources first. Account deletion revokes its Agent tokens.
- Plugin HTTP requests validate addresses at connection time and check each download redirect. The panel accepts forwarded headers from trusted proxies and uses cryptographically secure randomness for email verification codes.
- Pinch-to-zoom is available on mobile. The closed sidebar stays out of the keyboard focus order and can be closed with Escape. Speed-test tooltips follow the dark theme.
- Versions are panel `2.3.309`, Android / iOS `2.4.26`, Agent `2.2.219`, and ForwardX FXP runtime `2.2.124`.

## [2.3.308] - 2026-12-05

- GitHub Releases include Linux amd64 and arm64 Agent bundles for interactive setup, recovery, and upgrades using bundled binaries.
- Registration feedback directs users to sign in or reset their password. After email verification, the panel confirms when the address is already registered.
- Added the Crisp live support plugin with a floating window that follows the panel theme and docks on either side.
- Ticket settings can disable new attachments while keeping existing downloads available. Image links in messages are clickable.
- Host management and public monitoring show new rates on the next refresh once valid samples arrive. Rate queries reuse host liveness already read, and GitHub update checks run separately. Throttled `[HostMetrics]` logs help diagnose query delays, SQLite queueing, HTTP batches, and unavailable samples.
- Fixed Guard starting too early when an Agent receives the same configuration twice. Guard rate limits now synchronize after the queued Realm or other backend action completes.
- Dynamic rate limits use full measurement windows for activation and release to reduce frequent switching. Deleting a user cleans up related sessions and asks Agents to remove their rules. Payment receipts remain available for reconciliation.
- The panel now shows the HTTP status when an API request receives a web page from a reverse proxy or gateway.
- Versions are panel `2.3.308`, Android / iOS `2.4.25`, Agent `2.2.218`, and ForwardX FXP runtime `2.2.123`.

## [2.3.307] - 2026-12-02

- ForwardX V2 adds optional ForwardxWG, which requires Agent `2.2.217` on every node in the tunnel. This release also improves bidirectional TCP forwarding and speed tests on high-latency routes. V2 supports both TCP and UDP link speed tests.
- Fixed latency probes for chained multi-hop tunnels with fallback exits. Automatic and manual tests cover backup exits on the final hop, and the tunnel shows as reachable when any complete path is healthy. Related [#27](https://github.com/poouo/Forwardx/issues/27).
- Plans and metered resources can use dynamic rate limits. The panel temporarily throttles users based on average traffic and restores the original limit when the release conditions are met.
- Plans can set a payment deadline for online purchases and renewals. Checkout shows the time remaining, and customers can resume payment from their payment history. Check-in reward tiers now use relative weights.
- The panel retains each host's last metrics snapshot. Offline host cards show the snapshot and its timestamp in a fresh browser, or use placeholders if the older data has already been cleaned up. Public monitoring refreshes and retries automatically.
- Administrators can see account remarks in parentheses on subscription cards, billing records, rule ownership, support tickets, and other management views. Improved the plan card's traffic accounting layout and completed missing English translations.
- Agent installation prompts separately for Nginx and Mimic and skips both by default in non-interactive sessions. The panel upgrade interface shows preparation, asset checks, download, and installation progress.
- Versions are panel `2.3.307`, Android / iOS `2.4.24`, Agent `2.2.217`, and ForwardX FXP runtime `2.2.123`.

## [2.3.306] - 2026-11-30

- Added daily traffic rewards, disabled by default. Administrators can reward a specific plan, all selected plans, or one randomly selected plan. They can set the reward ranges in MB, tier probabilities, and expiry based on the plan's traffic cycle or a fixed number of months. Once enabled, users with eligible active subscriptions that have a traffic quota can check in from the dashboard and see rewards on subscription cards.
- Administrators can edit traffic quotas, port counts, and per-cycle renewal prices for individual subscriptions. Port changes are checked against existing rules. Existing payment orders keep their original amounts.
- Added Offline and Ungrouped host filters with counts. Offline hosts still appear in their assigned groups. Administrators can correct an IP location using a two-letter country or region code. Cards, lists, and maps use the correction until automatic detection is restored.
- Added PayPal Checkout with live payments, administrator sandbox testing, and configurable settlement currency. Checkout shows plan benefits, purchase duration, and a fee breakdown.
- Announcements can be scheduled with notifications sent at publication time. Fixed Telegram Web App launch data being lost when the panel home page redirects to sign-in.
- `fwxm` supports interactive installation, Agent panel URL and token changes, and standalone Mimic setup. Agent installation can make Nginx optional, and install and upgrade scripts check connection-tracking accounting.
- Versions are panel `2.3.306`, Android / iOS `2.4.23`, Agent `2.2.216`, and ForwardX FXP runtime `2.2.123`.

## [2.3.305] - 2026-11-24

- Administrators can enable reverse connections for single-entry, single-exit GOST TLS and ForwardX V2 tunnels. The exit connects to the entry, and forwarding rules keep using entry ports. The tunnel list shows connectivity and reconnection status. Related [#26](https://github.com/poouo/Forwardx/issues/26).
- Media checks improve visitor region detection, DNS unlock hints, and title availability checks. TikTok evaluates region and availability separately, recognizes regional restrictions, and confirms availability when the page returns a public video feed.
- Payment channels support percentage and fixed fees. Checkout shows the base amount, fee, and total. Wallet recharges credit the original amount.
- Administrators can search users by username, name, email, note, or ID. Announcements support images from external URLs embedded with Markdown or HTML.
- Plans add a single-leg mode that charges the sum of inbound and outbound rule traffic. Two-way mode accounts for both sides of the relay and charges twice that sum.
- Versions are panel `2.3.305`, Android / iOS `2.4.22`, Agent `2.2.216`, and ForwardX FXP runtime `2.2.123`. Upgrade the Agent for reverse GOST TLS tunnels and the updated media checks.

## [2.3.304] - 2026-11-23

- MCP `subscriptions.list` now returns active purchased traffic, administrator-granted traffic and their combined total in bytes. Query by user ID to get totals across all matching subscriptions, excluding expired add-ons and subscriptions.
- Monthly plans can offer quarterly, semiannual, annual and biennial billing at a fixed price or a percentage of the monthly base price for the period. Customers can select a cycle and quantity when buying or renewing a plan with multiple cycles, with support for wallet and online payments. Single-cycle plans allow one period per order.
- Administrators can record each host's renewal cost and currency per billing cycle and view them on host cards and in the host list.
- Direct GOST tunnel rules now follow changes to the primary entry host and keep their original ports. Port conflicts block the change. The deletion check can also repair stale rule references to the former entry host.
- Agent installation and upgrades use a dedicated ForwardX Nginx. The installer skips system package installation when it detects an existing Nginx or OpenResty instance to avoid updating or reloading the existing service.
- Switch between active and expired subscriptions under My Subscriptions and in the administrator's user details. The close button stays visible while scrolling long dialogs, and the sidebar account area shows notification account binding status.
- Versions are panel `2.3.304`, Android / iOS `2.4.21`, Agent `2.2.215`, and ForwardX FXP runtime `2.2.123`.

## [2.3.303] - 2026-11-20

- Buy multiple periods when purchasing or renewing a plan. Repurchasing the same plan extends the existing subscription, and traffic add-ons can be bought in multiples. Refined subscription cards, plan description previews, and the admin view of user traffic.
- GOST tunnel forwarding can reuse a shared exit port. Fixed sync failures when the GOST control API was still starting, and restored Guard rate limits for existing rules after Agent upgrades.
- Fixed failover groups rewriting unrelated rules and triggering false failovers after an individual rule change. The panel waits for the Agent to confirm the new configuration, avoids repeated writes, and promptly reconciles DDNS records left by removed members. Related [#25](https://github.com/poouo/Forwardx/issues/25).
- Improved live host traffic updates when configuration sync is busy. Fixed database health indicators during panel migration.
- Fixed encrypted media-check reporting and stale results briefly appearing when switching hosts. Improved region detection and checks for regional restrictions on AI services.
- Long announcements can be expanded on the announcements page. Refined host filters and reduced flicker and blurry text during transitions.
- Versions are panel `2.3.303`, Android / iOS `2.4.20`, Agent `2.2.215`, and ForwardX FXP runtime `2.2.123`. Upgrade the Agent for live host traffic, Guard recovery, and media-check improvements.

## [2.3.302] - 2026-11-18

- Added media-unlock checks from host cards for Netflix, Disney+, YouTube, Spotify, Bilibili TV, Bahamut and AbemaTV, plus availability checks for TikTok, Gemini, Grok, ChatGPT and Claude. Regions and DNS-unlock hints are shown when detected.
- Results arrive progressively and checks continue after closing the dialog. Reopening restores the latest results; IPv4 and IPv6 have separate views, missing address families are disabled, and the dialog now scrolls correctly on mobile.
- Hosts now register automatically through a universal installation command without pre-creating a host. Existing Agents retain dedicated recovery commands; discovery can be disabled or its key rotated, and the first online time is displayed.
- Agent installation and upgrades prepare Nginx and its stream module by default. Use `--mimic y` / `--mimic n` to select Mimic installation, or omit the option for an interactive prompt.
- Improved incremental FXP configuration updates to preserve sibling rule connections where possible. Fixed state inconsistencies after rapid changes and stale listeners returning after forwarding-engine switches.
- Fixed virtual exit ports on ForwardX tunnel rules being treated as occupied listeners; these rules no longer allocate unused exit ports when created or updated.
- Link speed tests use finer samples and batched reporting, with sequential playback for smoother gauges and charts, alongside path-handling and layout improvements.
- Fixed Agent online status, first online time, ungrouped filters and dashboard layouts. Probe views show cached values first and zero when no data exists.
- The Docker installer now prepares host time synchronization. Updated documentation for manual Docker deployment, discovery, Mimic options and unlock-check APIs.
- Version: panel `2.3.302`, Android / iOS `2.4.19`, Agent `2.2.214`, ForwardX FXP runtime `2.2.123`. Upgrade Agents and their FXP runtime for the new checks and configuration-update behavior.

## [2.3.301] - 2026-11-17

- Added edit and remove actions to the batch-enrollment host dialog, with the registration count kept in sync.
- Added upgrade and uninstall commands to the batch-enrollment command dialog; batch host editing now keeps the Agent-reported address read-only.
- Batch enrollment Tokens can register multiple independent Agents; each registered host appears in Host Management and heartbeats/events are resolved by installation identity.
- Moved the batch-enrollment switch below the description field; batch limits and expiry remain editable after creation.
- Fixed the rule group bar showing counts from other rule categories and opening an empty list after switching categories.
- Fixed batch exports retaining rules from the previously selected rule type after switching filters.
- Allow administrators to enable or disable self-renewal for individual assigned plans.
- Added a ForwardX low-latency exit strategy that selects by recent setup time and periodically rechecks routes.
- Improved exit diagnostics with failure/recovery and sampled setup timing logs; speed-test exports now include reproducible report metadata.
- Agent latency probes are now de-duplicated per target: when several rules, tunnel hops or group members point at the same address and port, it is probed once per round and the result is shared, instead of opening a burst of short-lived connections to that host.
- Mimic installs now use a panel build cache: once any host has compiled the kernel module, it is uploaded to the panel and hosts with the same kernel and architecture download and load it without installing kernel headers or a compiler. The cache is limited to hosts holding a valid Agent token; requests carry a signature, never the token.
- Slimmer Mimic source installs: distributions without packages compile only the kernel module and reuse a prebuilt CLI, so clang, llvm and bpftool are no longer installed. A full source build remains the fallback.
- Added `forwardx-mimic-repair.service`, which reinstalls the module at boot when a kernel upgrade leaves it unloadable.
- Version: panel `2.3.301`, Android / iOS `2.4.18`, Agent `2.2.213`, ForwardX FXP runtime `2.2.122` (unchanged). This release includes Agent probe and runtime-state changes; upgrade the Agent as well.

## [2.3.300] - 2026-11-13

- Added full-path speed tests for tunnels and forwarding chains, including multiple relays, selectable TCP / UDP, 10 seconds per direction by default, and live speed, gauges and charts.
- Results include average and peak speed, received bytes and duration, plus UDP loss and jitter, with JSON export. Upgrade every Agent along the path before testing.
- Documented speed-test usage and development APIs. Tests use temporary listening ports and the primary path for branched routes; V1 Mimic does not yet support UDP speed tests.
- Email settings add "Copy Admins": expiry and low-traffic reminders are summarized in one email to admins. Recipients are configurable; leave blank to send to all admin accounts.
- Fixed one rejected user address preventing email reminders for every user after it; disabled accounts no longer receive email reminders.
- Reminder de-duplication records are now cleaned up periodically so the settings table stops growing.
- Rewrote about 1,870 machine-translated strings in the English UI, with consistent terms for entry, exit, latency, probe and plan, and fixed mistranslations and placeholders glued to words.
- Fixed fractional port values stopping the Agent of that host from syncing configuration; existing data is corrected when the panel starts.
- Fixed the panel process possibly exiting when the Agent install script was requested during a brief database error.
- The Telegram bot now answers commands only in private chats, so one-time login links never appear in group chats.
- Limited how many host metric records a single query can return.
- Mobile filters on Rules and Host Management are collapsible, and summary cards can be hidden with the choice remembered.
- The dashboard traffic chart distinguishes inbound from outbound, with readable axes in dark mode.
- Unified inbound/outbound wording and refined small text, the switch off state, user summary cards and announcement typography.
- Shell scripts now always use LF line endings, fixing image builds from a Windows working tree.
- Versions: panel `2.3.300`, Android / iOS `2.4.18`, Agent `2.2.212`, ForwardX FXP runtime `2.2.122` (unchanged). Please upgrade the Agent as well.

## [2.3.299] - 2026-11-10

- Fixed delayed tunnel rule target updates and incorrect running status caused by old traffic reports.
- Open a user's dashboard in a separate window from User Management without affecting existing logins.
- Improved latency probing for UDP-only rules, including IPv6 and multi-address domains, with clearer failure details; upgrade the Agent as well.
- Recover passwords from the login page via verified email or linked Telegram using a one-time reset link; otherwise contact an administrator.
- Fixed slow or missing live rates in Host Management and public monitoring; upgrade the Agent as well.
- Refined host toolbars, metric cards and mobile typography, with consistent controls and hover feedback.
- Corrected the operations date range description and clarified live versus historical statistics.
- Unified entry/exit label and address typography across compact and standard rule cards.
- Versions: panel `2.3.299`, Android / iOS `2.4.17`, Agent `2.2.211`, ForwardX FXP runtime `2.2.122` (unchanged). Please upgrade the Agent as well.

## [2.3.298] - 2026-11-09

- View forwarding tools and install individual components such as Realm from the Agent SSH menu.
- IP limits now count concurrent source IPs across TCP/UDP, filtering short-lived scans; upgrade the Agent to enable this.
- Fixed free random ports being marked unavailable when forwarding tools are missing, with clear diagnostics.
- Fixed missing entries in port-forward self-tests and delayed runtime status recovery, with details for unconfirmed rules.
- Fixed group member changes potentially restoring a removed host's old DDNS address.
- Fixed FXP entry-group rule additions potentially failing; requires an Agent upgrade.
- Upload theme ZIP packages with streamlined theme management.
- Delete unpaid orders and toggle Telegram login separately.
- Improve host network speed statistics and monitoring pages.
- Versions: panel `2.3.298`, Android / iOS `2.4.16`, Agent `2.2.210`, ForwardX FXP runtime `2.2.122` (unchanged). Please upgrade the Agent as well.

## [2.3.297] - 2026-11-07

- Filter bulk rule actions by entry host and show host names and addresses in the rule list.
- Fix automatic IP switching stopping when a newly assigned IP remains unreachable.
- Keep compact rule card entries/exits on one line, with ellipses for long addresses and complete text on hover.
- Show IPv6 entries on standard rule cards, with individual address copying.
- Align entry, exit and statistics sections across standard rule cards in each row.
- Add one-way or two-way traffic accounting options for store plans.
- Plans support unlimited ports with 0 and no longer have a 1,024-port cap.
- Add site-wide theme management with custom theme import, preview and switching.
- Versions: panel `2.3.297`, Android / iOS `2.4.15`, Agent `2.2.209` and ForwardX FXP runtime `2.2.122` (both unchanged). No Agent upgrade is required for this release.

## [2.3.296] - 2026-11-03

- Reduce routine panel memory use with on-demand dependencies and automatic cleanup of idle IP databases and expired caches.
- Confirm automatic IP changes from observed addresses and sync linked forwarding configurations and DDNS.
- Support Epusdt v2 payments while retaining legacy compatibility.
- Add a remembered page-size selector to host management.
- Versions: panel `2.3.296`, Android / iOS `2.4.14`, Agent `2.2.209`, ForwardX FXP runtime `2.2.122` (unchanged). Upgrading the Agent is recommended.

## [2.3.295] - 2026-11-01

- Add per-host Agent panel URLs for reverse proxies and different network routes.
- Fix intermittent stalls caused by repeatedly retrying offline failover nodes.
- Improve Telegram connectivity in Docker and IPv4-first environments.
- Fix automatic IP switching and allow editing saved provider parameters.
- Check notices and updates on administrator visits to reduce background requests.
- Versions: panel `2.3.295`, Android / iOS `2.4.13`, Agent `2.2.208`, ForwardX FXP runtime `2.2.122` (unchanged). Upgrade the Agent and forwarding runtime `3.2.6-forwardx.2`; runtime updates may briefly interrupt connections.

## [2.3.294] - 2026-10-30

- Fix false database alerts during link tests and improve database startup and health checks.
- Add IPv4 + IPv6 DDNS for entry and failover groups; remove CNAME from new configurations.
- Fix missing multi-exit flags and V2 tunnel connections to domain-based hosts.
- Improve automatic IP-switch diagnostics and notify administrators by default for China health alerts.
- Versions: panel `2.3.294`, Android / iOS `2.4.12`, Agent `2.2.207` (upgrade recommended), ForwardX FXP runtime `2.2.122` (unchanged).

## [2.3.293] - 2026-10-28

- Distribute a locally source-built forwarding runtime with ForwardX naming and verified downloads; upgrade the Agent package to update existing nodes.
- Check developer notices on GitHub every 30 minutes, with bilingual popups independent of panel upgrades.
- Improve database network recovery, query backpressure and background summaries to reduce abnormal resource usage.
- Fix MySQL MCP token display and revocation; strengthen management permissions and installer secret generation.
- Clarify China health-check IP-switch waiting, errors and provider request intervals.
- Remind historical Docker deployments to check for placeholder JWT secrets; see the developer notice and upgrade guide.
- Versions: panel `2.3.293`, Android / iOS `2.4.11`, Agent `2.2.206`, ForwardX FXP runtime `2.2.122` (unchanged). The source-built forwarding runtime is `3.2.6-forwardx.1`; restarting it may briefly interrupt connections.

## [2.3.292] - 2026-10-26

- Queue bulk rule import, copy, edit, toggle, restart and delete in server memory with bottom-right counts, percentages and outcomes; continue across navigation, stop pending items and deduplicate submissions.
- Batch traffic-accounting user locks and quota updates with narrow projections; avoid repeated MySQL counter inserts and bound retries to rolled-back accounting conflicts.
- Add isolated multi-user rule CRUD, toggle and restart workloads with ownership, port-allocation and post-delete cache checks.
- Rotate panel and Agent main logs daily and automatically retain today plus the previous two days; panel log browsing and exports cover all three days.
- Fix clipped globe tooltips and their dark outer edge in host/rule views; position them using actual dimensions and visible bounds.
- Seek only the latest two metric samples per host on MySQL and PostgreSQL instead of ranking retained history.
- Batch subscription/add-on hydration and settings writes; permission reads fetch only resource IDs without unrelated pricing or traffic data.
- Aggregate host group counts in SQL, skip latency history for rule traffic summaries, and scope compatibility host queries in the database.

- Preserve sessions during database saturation or query failures and recover verification automatically.
- Combine authentication reads, batch host-metric permission checks, bound query queues, and back off failed live refreshes.
- Versions: panel `2.3.292`, Android / iOS `2.4.10`, Agent `2.2.205`, ForwardX FXP runtime `2.2.122` (unchanged). Upgrade the Agent to enable its daily log rotation.

## [2.3.291] - 2026-10-26

- Report host TCP/UDP socket counts from Agents and display them in the host list.
- Improve restricted-LXC traffic accounting with native GOST and existing Guard fallbacks; update both panel and Agent.
- Reset displayed port-resource traffic without affecting usage or billing; retain manual sync.
- Show self-test results as they arrive while pending parts continue, improving multi-entry diagnostics.
- Redesign host and rule globes and strengthen consistent card hover effects.
- Reduce resource usage in logging, setup queries, Agent queues and service checks; harden commands and sign-in security.
- Panel `2.3.291`; Android / iOS `2.4.9`; Agent `2.2.204`; ForwardX FXP runtime `2.2.122` (unchanged).

## [2.3.290] - 2026-10-24

- Use categorized dropdowns and single-column bulk workflows; add enable, pause, restart, delete, personal-group filters and failed-item retries. Restarts preserve paused states and statistics.
- Filter grouping candidates by add/remove action and target groups; align controls, stabilize initial loading and fix pagination/Apply to the footer.
- Import port ranges, lists and per-line `listener:target:port`; re-import TXT exports with listener ports and failed items preserved.
- Add a searchable AI model picker with refresh and custom input; fix DeepSeek model-list requests.
- Fix same-token replacement recovery. New Agents take ownership; updated retired instances stop syncing while preserving forwarding. Confirm copying linked installation commands.
- Move resource alerts to a dedicated service-management tab; select CPU, memory or disk per service, with all/specific/excluded hosts and administrator-only notifications.
- Fix clipping, blocked scrolling, crowded chart titles and overlapping metered controls in mobile dialogs; respect safe areas and browser-toolbar heights.
- Add mobile sidebar swipes, refine dashboard cards and host actions, and remove unnecessary settings gaps.
- Keep plans and metered resources card-only with drag sorting; improve narrow upgrade cards, version labels and statistics.
- Avoid redundant group-maintenance writes and batch member-host reads while preserving configuration sync and online recovery dispatch.
- Panel `2.3.290`; Android / iOS `2.4.8`; Agent `2.2.203`; ForwardX FXP runtime `2.2.122`. Same-token ownership requires matching Agent / FXP updates.

## [2.3.289] - 2026-10-23

- Compact operations ranking cards to fit their content; preview five entries and view the top ten in a dialog to reduce empty space.
- Add plan and metered-resource stock with sold-out visibility and ∞ for unlimited supply. Metered stock is per user, with per-user rule limits and release after all logical rules are deleted; transactional checks prevent overselling.
- Add short-lived display caches, request coalescing and bounded read queues, with write invalidation and per-user isolation.
- Give metered-plan descriptions the same Markdown/HTML editor, preview, templates and length limit as subscription plans.
- Address soft text in the forwarding-rule All view by removing persistent layer hints and duplicate card scaling while preserving expand/collapse transitions.
- Add custom metered-plan names in management and the store, falling back to resource names when blank.
- Show today's traffic on the left and cumulative traffic on the right of link-management cards, with days starting at 00:00 UTC+8.
- Fix initialization stalls during installation or upgrades on some MySQL 8.0 servers.
- Fix incorrect UDP reply source addresses in Agent-managed forwarding on multi-IP hosts; preserve the actual entry IP and separate sessions targeting different local IPs. Requires an Agent update.
- Fix text wrapping in narrow balance and promotion cards; give toggles a separate row and adapt the card grid to available width.
- Move the payment master switch into the top status card and remove its duplicate basic-settings section.
- Unify hover feedback across host, rule, overview and plugin cards with softer shadows and smoother transitions.

- Versions: panel `2.3.289`, Android / iOS `2.4.7`, Agent `2.2.202`, ForwardX FXP runtime `2.2.121`. Update the Agent for the multi-IP UDP fix.

## [2.3.288] - 2026-10-22

- Add scheduled operations reports with separate editable hour/minute dropdowns through the active notification channel; disabled by default, with a default send time of 00:00 UTC+8.
- Add counts to host, group, Token and service tabs, refreshed after additions and deletions.
- Preserve the current route title and tab-local navigation appearance during refresh; fix collapsed sidebar label clipping without caching authentication or access decisions.
- Compact tunnel card routes and protocols into one row; open entry/relay/exit details in a dialog and hop latency in a popover to avoid uneven rows and blank space.
- Show overall health in resting date blocks and intraday stability trends on hover/focus; preserve coverage gaps and add local outage/recovery/probe fixtures.
- Compact service/probe history into status blocks that expand to reveal dates on hover; use a dropdown on mobile and respect personal animation preferences.
- Fill today's service-latency chart from midnight to the current time, removing future blank space while keeping historical days complete.
- Show counts on all six link-management tabs, scoped to account permissions and search, and refresh after resource changes.
- Fix intermittently missing multi-entry tunnel latency with more frequent tunnel reports, independent live-sample refresh, restart warm-up and asynchronous hop details; requires an Agent update.
- Resume setup automatically after database-switch restarts, keep checking in the background, and match the initial database choice to the server dialect.
- Localize unsupported MySQL versions and unauthorized client hosts in setup status, connection tests and database saves.
- Remove Python and sysctl command dependencies from the BBR plugin using built-in Agent management, preserving validation, backups and rollback; requires the updated Agent.
- Keep rule card styling and switch positions stable across personal-group filters; reserve consistent control space and release idle sortable compositing layers.

- Versions: panel `2.3.288`, Android / iOS `2.4.6`, Agent `2.2.201`, ForwardX FXP runtime `2.2.121`. Update the Agent for built-in BBR management and probe-reporting improvements.

## [2.3.287] - 2026-10-21

- Make affiliate management, referral and operations pages fill the dashboard content width.
- Add author support under Open Source & Contact in Settings, with the README's wallet addresses and copy actions.
- Fix clipped card shadows in rules, host management and public monitoring while preserving hover and group disclosure effects.
- Add private rule groups with multi-group assignment, direct member selection, sorting and bulk editing; align card route/protocol/group badges in one row with a separate path; add a configurable group column, with Ungrouped last.
- Add floating horizontal scrollbars to wide host, rule, tunnel and forwarding-group lists without scrolling to the table bottom.
- Decrypt V1 forwarding frames in place with pooled buffers to reduce allocations and GC; skip payload pre-reads without PROXY reception to avoid a roughly 150ms delay for server-first connections.
- Add the official BBR manager with per-host parameters, visual/text editing, BBR + FQ preset and restore; add BBR and Live2D logos.
- Move rule quotas to an optional column and show card quota details in an info popover without increasing row or card height.
- Fill host and rule tables to the container width, using the last visible column to remove trailing blank space.
- Keep list settings panels within the available viewport height with scrollable options.
- Add per-account host list columns, ordering and resizable widths; split details for shorter rows and remove pinned edge columns and shadows.
- Prevent squeezed status badges and switches in link resource tables.
- Fix clipped dialog content and unreachable save actions in short browser windows.
- Fix invisible dialogs, blocked interactions and overridden drag transforms when interface animations are disabled.
- Save rule list columns, order and widths per account; compact quota and resource traffic summaries to prevent oversized rows.
- Keep the dashboard online indicator steady during background refreshes and give the date a subtle, theme-aware style.
- Add host URL connection checks with HTTP/HTTPS, timeout and status validation, measuring fresh-connection time to first byte (requires an Agent update).
- Fix custom branding and sidebar flashes on refresh, and overlapping confirmation actions in Chinese and English.
- Move per-host resource alert configuration and notification recipients to service management; show alerts, China health status and IP switch history at the bottom of Operations.
- Add a default-on, per-account animation switch in Profile to disable transitions, hover, list and chart animations.
- Compact host, rule, tunnel, plan, billing, reminder and settings forms: pair short fields on mobile while preserving space for long content; move switch guidance to hover/focus hints and disable unavailable controls.
- Add 1/5/15-minute load to host management and public monitoring: CPU tooltip in compact cards, CPU section in standard cards, and below region in lists (requires an Agent update).
- Scope traffic queries and resource loading by user; refresh home/operations summaries in the background and remove duplicate session lookups.
- Add isolated synthetic-data load tests and a local bottleneck report without touching development or production data.
- Combine host reminders and simplify copy; add opt-in traffic-threshold shutdown with a once-per-cycle guard (Agent update required).
- Move dashboard date/user filters and traffic summaries to the top.
- Fix ticket and affiliate sidebar visibility switches; align affiliate labels in admin navigation and settings.

- Versions: panel `2.3.287`, Android / iOS `2.4.5`, Agent `2.2.200`, ForwardX FXP runtime `2.2.121`. URL checks and V1 optimizations require an Agent/runtime update.

## [2.3.286] - 2026-10-19

- Fix Android build collisions from precompressed web assets; support repairing a missing release APK independently.
- Sync Android/iOS launcher icons with preset themes and light/dark mode; unify the default logo.
- Keep the browser-tab icon in sync with the panel theme and custom logo.
- Use two-column CAPTCHA settings with administrator-selected click verification or obfuscated image challenges, enforced server-side.
- Load only the current page on startup and prefetch on menu intent; preserve navigation and upgrade state without full-screen loading overlays.
- Add styled Excel billing exports for all/selected users (admins) or the current user's own ledger.
- Refine host editing and compact DDNS controls; add service-mode tabs and shorten health-check copy with collapsible help.
- Discover multiple public IPv4/IPv6 addresses with separate primary selections; add dual-stack DDNS and primary-only/all-address synchronization.
- Add China connectivity checks to host services: sustained failures trigger notifications and Agent-side private HTTP/HTTPS IP-switch APIs without reply confirmation, with cooldowns, rate caps, replay protection and address sync.
- Add exact AI user counts and actual traffic rankings with entity, date, direction and permission filters.
- Add administrator-only, read-only external MCP access in AI settings with expiring/revocable tokens, permission checks and rate limits.
- Add Ping summaries, route-hop visualization and host/rule configuration checks to Network Test.
- Add global resource status, security configuration checks and opt-in sustained resource alerts with recovery events and notifications.
- Retry FXP connection/hello setup on other candidates before business payload; fix same-port endpoint identity. Established-stream relay resumption is not included.
- Add persistent drag sorting for subscription plans and metered resources in card and table views, with matching store order.
- Default the rule list to My Rules instead of restoring the previous user filter.
- Fix rule drag sorting being disabled after selecting a category.
- Reposition map hover details to keep the active region visible.
- Speed up first and repeat visits; show cached dashboard data while sections refresh independently.
- Refresh login and registration with smooth transitions, a themed language selector and a cleaner layout for mobile, both languages and light/dark themes.
- Fix duplicate logos in the public homepage header.
- Improve legacy database upgrades and history cleanup to avoid startup blocking and clearly report migration failures.
- Clarify database errors with actionable access, permission and upgrade guidance.
- Show rule names instead of bare IDs in Operations traffic rankings.
- Center switch shadows to improve visual alignment.
- Check source-traffic dependencies and enable verified connection accounting during Agent installation and script upgrades, with clear failure warnings.
- Run panel health checks in the background without a full-screen refresh interstitial; retain outage diagnostics and recovery checks while avoiding duplicate startup requests.
- Fix stale multi-entry tunnel latency results and failed entries showing as untested; improve per-hop diagnostics.

- Versions: panel `2.3.286`, Android / iOS `2.4.4`, Agent `2.2.199`, ForwardX FXP runtime `2.2.120`. Multi-IP discovery and automatic IP switching require an Agent upgrade; launcher theme sync requires an App update.

## [2.3.285] - 2026-10-17

- Support entry groups for direct port forwarding, with unified management and all entries running concurrently.
- Simplify plan management: remove overview cards, move global switches into a settings dialog, and keep financial reporting in Billing and Operations.
- Use icon-only plan edit actions; support safe HTML / Markdown descriptions, preview and a starter template, with a 10,000-character limit.
- Use consistent colorful statistic icons in affiliate administration and user commission overviews.
- Color-code Operations and payment metrics and unify hover feedback on statistic and product cards, respecting touch devices and reduced-motion preferences.
- Move affiliate settings and the feature switch into the top-right settings dialog; separate sidebar visibility and preserve the existing enabled state.
- Add a ticket management settings dialog for feature and notification master switches; keep sidebar visibility independent and preserve history and personal notification preferences.
- Reload the development backend after code changes while preserving debug data to prevent missing ticket-settings APIs; hide switch states when settings cannot be loaded.
- Fix the sticky top navigation disappearing while dropdowns are open by unifying overlay scroll locking.
- Align port-entry group cards and lists with forwarding-chain layouts; show node details in a dialog without stretching adjacent cards.
- Keep panel upgrade polling and completion countdowns active in the background; preserve refresh deadlines across navigation and refresh each task only once.
- Add resource traffic totals and per-entry runtime status; include tunnel traffic and unique rule-reference counts for tunnels, chains, entry groups and exit groups.
- Add ny / Nyanpass rule import (Experimental).
- Add an operations dashboard for billing, traffic history, source IP rankings and an offline map; include static payment, wallet-spending and order-status donut charts with separate currencies.
- Add 5s / 10s / 30s / off auto-refresh options; pause when off-page or hidden.
- Fix scheduled history cleanup failures on some MySQL deployments.
- Fix EasyPay signing, relative payment links and Alipay timestamps; improve key compatibility, WeChat settings, response verification and merchant identity checks.
- Unify recharge/renewal checkout and fulfillment states; add active reconciliation, verified late-payment recovery and localized payment diagnostics.
- Consolidate orders into Billing & Redemption with server-side ledger/balance pagination and preserved payment diagnostics.
- Add per-host online/offline notification switches, enabled by default, without affecting monitoring or failover.
- Preserve sidebar scroll position; use searchable, paginated user selectors with an initial list for quick selection.
- Improve error messages, automatic retries and panel/Agent diagnostic logs.
- Fix host-dependency navigation and rechecks so linked resources are not mistaken for missing ones.
- Smooth settings save feedback to reduce flicker and layout shifts.
- Remove disabled legacy filtering, unused components, duplicate installer code and Android sample tests; retain required data migration compatibility.
- Consolidate documentation and navigation; document payments, billing/redemption, operations and new workflows with local demo screenshots.
- Improve V3 tunnel stability, security and multi-exit failover; V3 is not yet available in the panel.
- Versions: panel `2.3.285`, Android / iOS `2.4.3`, Agent `2.2.198`, ForwardX FXP runtime `2.2.119`.

Upgrade note: V3 entry and exit must be upgraded together; older V3 runtimes are incompatible. V1/V2 protocols remain compatible.

## [2.3.284] - 2026-10-13

- Add optional affiliates and support tickets, with global/per-user ticket notification switches for Telegram / Discord.
- Retain latency and host availability history for 30 days, with color-coded daily navigation, hover statistics, offline details and a Today shortcut; optimize indexes, queries and batched cleanup.
- Support SOCKS/HTTP proxies for Agent installation, management traffic and upgrades. Add the `fwxm` SSH menu for status, restart, logs, proxies, repair and panel admin password recovery. Proxies cover management/downloads, not forwarded traffic.
- Refine dashboard, sidebar, mobile safe areas and numeric displays; provide 20 local avatars and show cancelled plans only in billing.
- Correct active-member forwarding-group link tests and stale child-rule references, preserving real dependencies and Agent cleanup acknowledgements.
- Reorganize both READMEs and deployment guides, including proxy, SSH management, upgrade, backup and recovery instructions.
- Versions: panel `2.3.284`, Android / iOS `2.4.2`, Agent `2.2.197`, ForwardX FXP runtime `2.2.118` (unchanged). Agent proxy support requires an Agent upgrade; upgrades are not guaranteed to preserve active connections.

## [2.3.283] - 2026-10-12

- Refresh themes, cards and transitions; simplify help and pagination, improve dark/light and mobile layouts, and retain the React architecture.
- Complete English UI, theme and wallpaper labels; fix language switching, header alignment and hot-update dialog errors; reorder Google sign-in settings.
- Fix mismatched rule search counts/results, improve host removal and stale-reference/notification cleanup, and let custom plan descriptions replace defaults.
- Add GOST and V1/V2 tunnel rules incrementally to reduce disruption to existing connections; port conflicts preserve existing rules.
- Support per-source-IP TCP connection limits for ordinary forwarding, shared per user and entry host. UDP is excluded; update the Agent.
- Reorganize deployment and usage docs, clarify traffic/probe statistics, and verify GitHub Pages publication.
- Versions: panel `2.3.283`, Android / iOS `2.4.1`, Agent `2.2.196`, ForwardX FXP runtime `2.2.118`. Incremental tunnel updates require matching Agent/runtime upgrades; the upgrade itself is not guaranteed connection-preserving.
