// Seven days free, then buy it once and keep it.
//
// Both Apple builds work this way. Windows is sold separately through the
// Microsoft Store and is never gated here.
//
// The clock is not a date on this device that anyone could put back. Starting
// the trial buys a free item from the store, and the trial began whenever the
// store says that purchase happened. That time is tied to the Apple Account, so
// deleting the app, wiping its folder or moving to another Mac does not start
// the seven days again. license.json is only a copy kept to hand.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

#[cfg(any(target_os = "macos", target_os = "ios"))]
use tauri_plugin_iap::{IapExt, PurchaseRequest};

// These must match the two items in App Store Connect exactly. Only letters,
// numbers, full stops and underscores are allowed there, which this bundle id
// already satisfies.
#[cfg(any(target_os = "macos", target_os = "ios"))]
const UNLOCK_ID: &str = "com.eeriegoesd.moretimeathome.unlock";
#[cfg(any(target_os = "macos", target_os = "ios"))]
const TRIAL_ID: &str = "com.eeriegoesd.moretimeathome.trial";

// Everything the store sells here is a one-off, never a subscription.
#[cfg(any(target_os = "macos", target_os = "ios"))]
const ONE_OFF: &str = "inapp";

// How long the trial runs. Must match TRIAL_DAYS in the page.
#[cfg(any(target_os = "macos", target_os = "ios"))]
const TRIAL_MS: i64 = 7 * 86_400_000;

// What we remember between launches. The store is what actually decides; this
// is only so the app has something to show before the store answers.
#[derive(Serialize, Deserialize, Default, Clone)]
struct License {
    #[serde(default)]
    owned: bool,
    #[serde(default)]
    trial_start_ms: i64,
    // trial_now()'s memory: the trial time last saved, and this device's clock
    // at that moment.
    #[serde(default)]
    last_seen_ms: i64,
    #[serde(default)]
    last_clock_ms: i64,
}

// The same words are in main.js (STORE_UNREACHABLE); keep the two identical.
#[cfg(any(target_os = "macos", target_os = "ios"))]
const STORE_UNREACHABLE: &str =
    "Can't connect to the App Store. Check your internet connection and try again.";

// What the page gets back. `store_ready` is what keeps the app open while the
// items do not exist yet, and it is not optional: two fields cannot say "no
// answer", which is exactly the case that locks everybody out.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub owned: bool,
    pub trial_start_ms: i64,
    pub store_ready: bool,
    // trial_now(): the page counts the days from this, not from its own clock.
    pub now_ms: i64,
}

fn license_path(app: &AppHandle) -> PathBuf {
    let dir = app
        .path()
        .app_local_data_dir()
        .expect("could not resolve app data dir");
    std::fs::create_dir_all(&dir).ok();
    dir.join("license.json")
}

fn read_license(app: &AppHandle) -> License {
    std::fs::read_to_string(license_path(app))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn write_license(app: &AppHandle, license: &License) {
    if let Ok(text) = serde_json::to_string(license) {
        std::fs::write(license_path(app), text).ok();
    }
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// The Apple builds
// ---------------------------------------------------------------------------

// The time the trial is measured by. It moves forward with the clock but
// ignores the clock being put back, and is never earlier than the start Apple
// recorded, so setting the date back cannot keep the trial running.
#[cfg(any(target_os = "macos", target_os = "ios"))]
fn trial_now(app: &AppHandle, trial_start_ms: i64) -> i64 {
    let mut c = read_license(app);
    let clock = now_ms();
    let moved = if c.last_seen_ms == 0 {
        clock
    } else {
        c.last_seen_ms + (clock - c.last_clock_ms).max(0)
    };
    let now = moved.max(trial_start_ms);
    if clock < c.last_clock_ms || now > c.last_seen_ms + 60_000 {
        c.last_seen_ms = now;
        c.last_clock_ms = clock;
        write_license(app, &c);
    }
    now
}

// Has the store actually heard of our items? Everything hangs off this. The
// store answers "not owned" for an item it has never seen, so asking about
// ownership tells us nothing until this says yes.
#[cfg(any(target_os = "macos", target_os = "ios"))]
async fn store_ready(app: &AppHandle) -> bool {
    matches!(
        app.iap()
            .get_products(vec![UNLOCK_ID.to_string()], ONE_OFF.to_string())
            .await,
        Ok(found) if found.products.iter().any(|p| p.product_id == UNLOCK_ID)
    )
}

// Asks the store where things stand and writes the answer down.
#[cfg(any(target_os = "macos", target_os = "ios"))]
async fn refresh(app: &AppHandle) -> Result<License, String> {
    let owned = app
        .iap()
        .get_product_status(UNLOCK_ID.to_string(), ONE_OFF.to_string())
        .await
        .map_err(|e| e.to_string())?
        .is_owned;

    // The trial began when the free item was bought, whatever this device's
    // own clock says.
    let trial_start_ms = app
        .iap()
        .get_product_status(TRIAL_ID.to_string(), ONE_OFF.to_string())
        .await
        .ok()
        .filter(|status| status.is_owned)
        .and_then(|status| status.purchase_time)
        .unwrap_or(0);

    // Update the copy in place, so trial_now()'s memory is kept.
    let mut license = read_license(app);
    license.owned = owned;
    license.trial_start_ms = trial_start_ms;
    write_license(app, &license);
    Ok(license)
}

// True while the app may be used. Only a trial that has STARTED and then run
// out closes it. Owning it, being inside the seven days, and not having started
// yet all pass.
//
// Not having started has to pass: on a fresh install nothing has been bought,
// and if this said no, the app would refuse to do anything before the person
// ever reached the button that starts the trial.
//
// It also says yes whenever the store cannot answer, so a paying customer is
// never shut out by an outage or a launch with no internet.
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub async fn has_access(app: &AppHandle) -> bool {
    if !store_ready(app).await {
        return true;
    }
    let license = match refresh(app).await {
        Ok(l) => l,
        Err(_) => return true,
    };
    if license.owned {
        return true;
    }
    !(license.trial_start_ms > 0
        && trial_now(app, license.trial_start_ms) >= license.trial_start_ms + TRIAL_MS)
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub async fn has_access(_app: &AppHandle) -> bool {
    true
}

// ---------------------------------------------------------------------------
// What the page calls
// ---------------------------------------------------------------------------

#[cfg(any(target_os = "macos", target_os = "ios"))]
pub async fn iap_status(app: AppHandle) -> Status {
    if !store_ready(&app).await {
        let cached = read_license(&app);
        return Status {
            owned: cached.owned,
            trial_start_ms: cached.trial_start_ms,
            store_ready: false,
            now_ms: now_ms(),
        };
    }
    match refresh(&app).await {
        Ok(license) => Status {
            owned: license.owned,
            trial_start_ms: license.trial_start_ms,
            store_ready: true,
            now_ms: trial_now(&app, license.trial_start_ms),
        },
        Err(_) => {
            let cached = read_license(&app);
            Status {
                owned: cached.owned,
                trial_start_ms: cached.trial_start_ms,
                store_ready: false,
                now_ms: now_ms(),
            }
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub async fn iap_status(app: AppHandle) -> Status {
    let cached = read_license(&app);
    Status {
        owned: cached.owned,
        trial_start_ms: cached.trial_start_ms,
        store_ready: false,
        now_ms: 0,
    }
}

// The price as the store writes it in the customer's own country and currency.
// Never a number typed into the app.
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub async fn iap_price(app: AppHandle) -> String {
    app.iap()
        .get_products(vec![UNLOCK_ID.to_string()], ONE_OFF.to_string())
        .await
        .ok()
        .and_then(|found| {
            found
                .products
                .into_iter()
                .find(|p| p.product_id == UNLOCK_ID)
                .and_then(|p| p.formatted_price)
        })
        .unwrap_or_default()
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub async fn iap_price(_app: AppHandle) -> String {
    String::new()
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
pub async fn iap_start_trial(app: AppHandle) -> Result<i64, String> {
    let bought = app
        .iap()
        .purchase(PurchaseRequest {
            product_id: TRIAL_ID.to_string(),
            product_type: ONE_OFF.to_string(),
            options: None,
        })
        .await
        .map_err(|e| e.to_string())?;

    // The store's own record decides; the purchase answer is the fallback.
    let license = refresh(&app).await.map_err(|_| STORE_UNREACHABLE.to_string())?;
    if license.trial_start_ms > 0 {
        return Ok(license.trial_start_ms);
    }
    let mut license = read_license(&app);
    license.trial_start_ms = bought.purchase_time;
    write_license(&app, &license);
    Ok(license.trial_start_ms)
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub async fn iap_start_trial(_app: AppHandle) -> Result<i64, String> {
    Err("Purchases are only available in the App Store build.".into())
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
pub async fn iap_buy(app: AppHandle) -> Result<bool, String> {
    app.iap()
        .purchase(PurchaseRequest {
            product_id: UNLOCK_ID.to_string(),
            product_type: ONE_OFF.to_string(),
            options: None,
        })
        .await
        .map_err(|e| e.to_string())?;
    refresh(&app)
        .await
        .map(|license| license.owned)
        .map_err(|_| STORE_UNREACHABLE.to_string())
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub async fn iap_buy(_app: AppHandle) -> Result<bool, String> {
    Err("Purchases are only available in the App Store build.".into())
}

// For a reinstall, or a second Mac.
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub async fn iap_restore(app: AppHandle) -> Result<bool, String> {
    app.iap()
        .restore_purchases(ONE_OFF.to_string())
        .await
        .map_err(|e| e.to_string())?;
    // Success only when Apple answered; a failed read never overwrites the copy.
    refresh(&app)
        .await
        .map(|license| license.owned)
        .map_err(|_| STORE_UNREACHABLE.to_string())
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub async fn iap_restore(_app: AppHandle) -> Result<bool, String> {
    Err("Purchases are only available in the App Store build.".into())
}
