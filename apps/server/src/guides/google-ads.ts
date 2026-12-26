/**
 * Google Ads (ads.google.com) playbook for the agent. Page locations come from Google's own UI maps
 * ("Navigate your Google Ads serving account", answer 17083203; "... manager account", 17083525),
 * shortcuts from answer 7282037, downloads from 2404176 / 2404036, switching from 1722062.
 * Checked 2026-11-21 (direct URLs and 404s confirmed in a 3-account audit the same day). Google moves things: when a path below fails, use G then T (page search).
 */
export const GOOGLE_ADS_GUIDE = `# Google Ads in Jolt: where things are and how to gather data

## Screen layout (new Google Ads experience)
- **Top bar**: page search (G then T finds any page by name), Help, Refresh (Shift+R), and top right the
  account: name + 10-digit customer ID (123-456-7890). Click the profile image / account name there to
  switch to another Google Ads account the same Google login can reach.
- **Main menu** (far left column): Create (+), Campaigns, Goals, Tools, Billing, Admin.
  Manager (MCC) accounts also have **Accounts**.
- **Section menu**: the second column that opens for the main-menu item (e.g. Campaigns > Insights and reports).
- **Filter bar** (above the content): the view picker "All campaigns" -> pick one campaign, or a campaign
  type (Search, Display, Video, Shopping, PMax...). Data on every page is scoped to this view.
- **Date range picker**: top right of the content area (default is usually "Last 30 days"). Always set it
  and read it back before collecting numbers.
- **Table toolbar** (right above each table): Filter, Segment, Columns, and Download.

## Where each page is (serving account)
| Need | Path |
| --- | --- |
| Overview (summary cards) | Campaigns > Overview (G then O) |
| Recommendations | G then Y |
| Campaigns table | Campaigns > Campaigns (G then C) |
| Ad groups / Ads | Campaigns > Campaigns > Ad groups (G then J) / Ads (G then A) |
| Assets (call, message/WhatsApp, lead form assets) | Campaigns > Assets (no direct URL: /aw/assets is a 404; use the menu or G then T) |
| Search keywords | Campaigns > Audiences, keywords, and content > Search keywords (G then K) |
| Audiences / Locations / Content / Placements / Ad schedule / Dynamic ad targets | Campaigns > Audiences, keywords, and content > (that item) |
| Search terms | Campaigns > Insights and reports > Search terms |
| Auction insights | Campaigns > Insights and reports > Auction insights |
| Devices, locations, ad schedule results | Campaigns > Insights and reports > Where and when ads showed |
| Landing pages | Campaigns > Insights and reports > Landing pages |
| Report editor (custom reports) | Campaigns > Insights and reports > Report editor |
| Dashboards | Campaigns > Insights and reports > Dashboards |
| Change history | Campaigns > Change history |
| Drafts / Experiments / Ad variations | Campaigns > Campaigns > Drafts / Experiments (> Ad variations) |
| Campaign settings (incl. URL options) | Campaigns > Campaigns > Settings (G then S) |
| Conversions (every conversion action, status, Primary/Secondary) | Goals > Conversions > Summary; direct: /aw/conversions/all |
| Attribution | Goals > Attribution |
| Keyword / Performance / Reach Planner | Tools > Planning > (planner) |
| Audience manager | Tools > Shared library > Audience manager |
| Bulk upload (spreadsheets) | Tools > Bulk actions > Upload spreadsheets |
| Seasonality adjustments / data exclusions | Tools > Budgets and bidding > Adjustments > Seasonal / Exclusions |
| Auto-tagging and account settings | Admin > Account settings (no direct URL: /aw/accountsettings is a 404) |
| Linked accounts (GA4, Tag Manager, Search Console, YouTube, Business Profile) | Tools > Data manager; direct: /aw/datamanager |
| Billing | Billing (G then B) |

## Manager (MCC) accounts
- **Accounts > Performance**: one table with every client account's metrics. For cross-account numbers
  under ONE login this is the fastest source (no switching needed).
- Accounts > Budgets, Accounts > Notifications, Accounts > Sub-account settings.
- Goals > Measurement > Attribution; Admin > Manager account settings (auto-tagging).
- G then U: Managed accounts. Open a client account by clicking its name; its own menu then applies.

## Keyboard shortcuts (press with browser_press_key; G then X = two presses)
Shift+? list all | G T page search | Shift+N new item | Shift+R refresh data | Shift+H quick help |
G B billing | G O overview | G Y recommendations | G C campaigns | G J ad groups | G A ads |
G K search keywords | G S campaign settings | G U managed accounts | Shift+W view filter |
Shift+A all campaigns | Shift+S / D / V / P Search / Display / Video / Shopping campaigns view.

## Recipes for gathering data (read-only)
1. **Confirm the account first**: read the account name and customer ID (123-456-7890) in the top bar,
   from the snapshot or a screenshot. Several profiles = several accounts; never mix their numbers.
2. **Set the date range**, then read it back from the picker.
3. **Read a table**: try \`browser_extract {kind:"tables"}\`; if it returns nothing (Ads uses custom grids),
   use \`browser_snapshot\` (mode full) and read the rows, or \`browser_find {role:"row"}\`. The **Total**
   rows at the bottom of the table hold the account/filtered totals: prefer them to adding rows up.
4. **Large or exact data**: table toolbar > Download > a format (Excel CSV, CSV, TSV, PDF, XLSX, XML or
   Google Sheets). Note the file goes to the user's Downloads folder; Jolt cannot read it, so tell the user
   or choose Google Sheets. "More options" adds segments.
5. **Custom cuts**: Report editor > + (new report) > table, drag dimensions/metrics; or Segment on any table
   (by day, device, network, conversion action...).
6. **Several accounts at once**: one Chrome profile per Google login, each named in its Jolt popup
   (e.g. "Ads A"). Call the same steps with \`profile: "Ads A"\`, \`"Ads B"\`, \`"Ads C"\` in parallel;
   browser_profiles shows which is where. Inside one login, switch accounts from the top-right account
   picker, or use an MCC's Accounts > Performance.

## Gotchas
- Numbers are formatted with the account currency and locale ("₹1,234.50", "1.2K"); keep the currency
  per account when comparing.
- Recent data is not final (conversions can arrive days later); say which date range and when you read it.
- The page is a single-page app: after a menu click, wait (browser_wait_for text of the new page title)
  before reading, and take a new snapshot (old refs go stale).
- Dropdowns and date pickers are custom widgets: open them with browser_click, then pick the option with
  browser_click_text.
- Edits in Google Ads go live immediately (budgets, bids, pausing). Do not change anything unless the user
  asked; run the session with JOLT_POLICY=ask for an approval prompt on risky clicks.
- If a path above is missing, Google moved it: press G then T and type the page name.
- **Direct URLs** (/aw/...): keep the account query string of the current URL (ocid, euid, __u, __c,
  authuser) or Ads may open a different account; copy it from the Page URL of your last snapshot.
- Side panels such as the Google tag "Manage" panel can be iframes: a cross-origin one cannot be read
  or clicked by text; take a screenshot, or open the same setting from its own page instead.
- Right after a navigation the Ads shell shows a loading screen; wait for a word of the NEW page's
  table (e.g. its column header), not for a word the previous page also had.
`;
