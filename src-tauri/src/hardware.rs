use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// Queries SMBIOS firmware tables on Windows via kernel32!GetSystemFirmwareTable
#[cfg(target_os = "windows")]
fn get_smbios_raw_bytes() -> Option<Vec<u8>> {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetSystemFirmwareTable(
            firmware_table_provider_signature: u32,
            firmware_table_id: u32,
            p_firmware_table_buffer: *mut u8,
            buffer_size: u32,
        ) -> u32;
    }

    unsafe {
        // 'RSMB' in little-endian ASCII: 0x52534D42
        let sig: u32 = 0x52534D42;
        let size = GetSystemFirmwareTable(sig, 0, std::ptr::null_mut(), 0);
        if size == 0 {
            return None;
        }

        let mut buf = vec![0u8; size as usize];
        let bytes_read = GetSystemFirmwareTable(sig, 0, buf.as_mut_ptr(), size);
        if bytes_read == 0 || bytes_read > size {
            return None;
        }
        Some(buf)
    }
}

/// Retrieves Windows MachineGuid from HKLM\SOFTWARE\Microsoft\Cryptography
#[cfg(target_os = "windows")]
fn get_machine_guid() -> Option<String> {
    use winreg::enums::HKEY_LOCAL_MACHINE;
    use winreg::RegKey;

    let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
    let crypto_key = hklm.open_subkey("SOFTWARE\\Microsoft\\Cryptography").ok()?;
    crypto_key.get_value("MachineGuid").ok()
}

/// Extracts strictly immutable SMBIOS identity tables (Type 1 System Info minus Wake-up Type,
/// Type 2 Baseboard, Type 3 System Enclosure) so volatile battery/sensor/event-log/OEM tables
/// never mutate the device fingerprint across reboots or power transitions.
#[cfg(target_os = "windows")]
fn extract_immutable_smbios_identity(raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    // RawSMBIOSData begins with an 8-byte header before the SMBIOS structure table
    if raw.len() <= 8 {
        return out;
    }
    let table = &raw[8..];
    let mut i = 0usize;
    while i + 3 < table.len() {
        let struct_type = table[i];
        let struct_len = table[i + 1] as usize;
        if struct_len < 4 || i + struct_len > table.len() {
            break;
        }
        // Scan past formatted area and its double-null-terminated string table
        let mut str_end = i + struct_len;
        while str_end + 1 < table.len() && !(table[str_end] == 0 && table[str_end + 1] == 0) {
            str_end += 1;
        }
        let next_i = if str_end + 1 < table.len() {
            str_end + 2
        } else {
            table.len()
        };

        // Type 127 marks End-of-Table
        if struct_type == 127 {
            break;
        }

        if struct_type == 1 || struct_type == 2 || struct_type == 3 {
            out.push(struct_type);
            if struct_type == 1 && struct_len >= 0x19 {
                // Skip handle (bytes 2..4) and volatile Wake-up Type byte (offset 0x18)
                out.extend_from_slice(&table[i + 4..i + 0x18]);
                if struct_len > 0x19 {
                    out.extend_from_slice(&table[i + 0x19..i + struct_len]);
                }
            } else {
                out.extend_from_slice(&table[i + 4..i + struct_len]);
            }
            if next_i > i + struct_len {
                out.extend_from_slice(&table[i + struct_len..next_i]);
            }
        }

        i = next_i;
    }
    out
}

/// Computes the persistent Silicon Hardware Fingerprint (Format: DWNX-XXXX-XXXX-XXXX-XXXX)
pub fn derive_silicon_hardware_id() -> String {
    let mut hasher = Sha256::new();

    // 1. Immutable SMBIOS identity structures (falls back to raw SMBIOS only if parser finds none)
    #[cfg(target_os = "windows")]
    if let Some(smbios) = get_smbios_raw_bytes() {
        let immutable = extract_immutable_smbios_identity(&smbios);
        if !immutable.is_empty() {
            hasher.update(&immutable);
        } else {
            hasher.update(&smbios);
        }
    }

    // 2. Windows Registry MachineGuid
    #[cfg(target_os = "windows")]
    if let Some(guid) = get_machine_guid() {
        hasher.update(guid.as_bytes());
    }

    // 3. Static Compile-Time Target Identity (no mutable shell env vars)
    let arch = std::env::consts::ARCH;
    let os = std::env::consts::OS;
    hasher.update(arch.as_bytes());
    hasher.update(os.as_bytes());

    let result = hasher.finalize();
    let hex_hash = format!("{:x}", result);

    // Format as 16-character grouped identifier: DWNX-XXXX-XXXX-XXXX-XXXX
    let chunk1 = &hex_hash[0..4];
    let chunk2 = &hex_hash[4..8];
    let chunk3 = &hex_hash[8..12];
    let chunk4 = &hex_hash[12..16];

    format!("DWNX-{}-{}-{}-{}", chunk1, chunk2, chunk3, chunk4).to_uppercase()
}

/// Resolves installation directory
pub fn get_app_install_dir() -> Option<PathBuf> {
    if let Ok(current_exe) = std::env::current_exe() {
        if let Some(parent) = current_exe.parent() {
            if parent.file_name().and_then(|n| n.to_str()) == Some("core") {
                return parent.parent().map(|p| p.to_path_buf());
            }
            return Some(parent.to_path_buf());
        }
    }
    None
}

/// Path to the local installation hardware ID file ($INSTDIR/security/hardware_id.dat)
pub fn get_install_hardware_id_path() -> Option<PathBuf> {
    get_app_install_dir().map(|dir| dir.join("security").join("hardware_id.dat"))
}

/// Path to local installation hardware ban file ($INSTDIR/security/hardware_ban.dat)
pub fn get_install_ban_file_path() -> Option<PathBuf> {
    get_app_install_dir().map(|dir| dir.join("security").join("hardware_ban.dat"))
}

/// Path to AppData sidecar hardware ban file (%LOCALAPPDATA%/com.downex.manager/hardware_ban.dat)
pub fn get_appdata_ban_file_path() -> Option<PathBuf> {
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        Some(PathBuf::from(local_app).join("com.downex.manager").join("hardware_ban.dat"))
    } else {
        None
    }
}

/// Path to ProgramData shared hardware ban file (%ALLUSERSPROFILE%/Downex/hardware_ban.dat)
pub fn get_programdata_ban_file_path() -> Option<PathBuf> {
    if let Ok(prog_data) = std::env::var("ALLUSERSPROFILE") {
        Some(PathBuf::from(prog_data).join("Downex").join("hardware_ban.dat"))
    } else {
        None
    }
}

const REG_IDENTITY_SUBKEY: &str = r"Software\Downex\DeviceIdentity";

fn is_valid_canonical_hwid(candidate: &str) -> bool {
    let trimmed = candidate.trim();
    if trimmed.len() != 24 || !trimmed.starts_with("DWNX-") {
        return false;
    }
    let parts: Vec<&str> = trimmed.split('-').collect();
    parts.len() == 5
        && parts[0] == "DWNX"
        && parts[1..]
            .iter()
            .all(|seg| seg.len() == 4 && seg.chars().all(|c| c.is_ascii_hexdigit()))
}

fn compute_identity_seal(hwid: &str, machine_guid: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(hwid.trim().to_uppercase().as_bytes());
    hasher.update(b"|");
    hasher.update(machine_guid.trim().as_bytes());
    hasher.update(b"|DOWNEX_IDENTITY_ANCHOR_V1");
    format!("{:x}", hasher.finalize())
}

#[cfg(target_os = "windows")]
fn read_registry_anchored_hwid(machine_guid: &str) -> Option<String> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key = hkcu.open_subkey(REG_IDENTITY_SUBKEY).ok()?;
    let hwid: String = key.get_value("HardwareId").ok()?;
    let saved_guid: String = key.get_value("MachineGuid").ok()?;
    let seal: String = key.get_value("AnchorSeal").ok()?;

    let clean_hwid = hwid.trim().to_uppercase();
    if !is_valid_canonical_hwid(&clean_hwid) {
        return None;
    }
    if !machine_guid.is_empty() && saved_guid.trim() != machine_guid.trim() {
        return None;
    }
    if seal == compute_identity_seal(&clean_hwid, machine_guid) {
        Some(clean_hwid)
    } else {
        None
    }
}

#[cfg(not(target_os = "windows"))]
fn read_registry_anchored_hwid(_machine_guid: &str) -> Option<String> {
    None
}

#[cfg(target_os = "windows")]
fn write_registry_anchored_hwid(hwid: &str, machine_guid: &str) {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if let Ok((key, _)) = hkcu.create_subkey(REG_IDENTITY_SUBKEY) {
        let clean = hwid.trim().to_uppercase();
        let seal = compute_identity_seal(&clean, machine_guid);
        let _ = key.set_value("HardwareId", &clean);
        let _ = key.set_value("MachineGuid", &machine_guid);
        let _ = key.set_value("AnchorSeal", &seal);
    }
}

#[cfg(not(target_os = "windows"))]
fn write_registry_anchored_hwid(_hwid: &str, _machine_guid: &str) {}

fn read_appdata_hardware_id() -> Option<String> {
    let local_app = std::env::var("LOCALAPPDATA").ok()?;
    let sidecar = PathBuf::from(local_app)
        .join("com.downex.manager")
        .join("hardware_id.json");
    let raw = std::fs::read_to_string(&sidecar).ok()?;
    let parsed = serde_json::from_str::<serde_json::Value>(&raw).ok()?;
    let id = parsed
        .get("hardware_id")
        .and_then(|v| v.as_str())?
        .trim()
        .to_uppercase();
    if is_valid_canonical_hwid(&id) {
        Some(id)
    } else {
        None
    }
}

fn read_programdata_hardware_id() -> Option<String> {
    let prog_data = std::env::var("ALLUSERSPROFILE").ok()?;
    let p = PathBuf::from(prog_data).join("Downex").join("hardware_id.dat");
    let raw = std::fs::read_to_string(&p).ok()?;
    let clean = raw.trim().to_uppercase();
    if is_valid_canonical_hwid(&clean) {
        Some(clean)
    } else {
        None
    }
}

fn resolve_or_anchor_hwid(db: Option<&crate::db::DatabaseManager>) -> String {
    static CACHED_HWID: OnceLock<String> = OnceLock::new();
    if let Some(cached) = CACHED_HWID.get() {
        return cached.clone();
    }

    #[cfg(target_os = "windows")]
    let machine_guid = get_machine_guid().unwrap_or_default();
    #[cfg(not(target_os = "windows"))]
    let machine_guid = String::new();

    // 1. Authoritative HKCU sealed device identity (identical across installed, dev terminal, and CLI runs)
    let hwid = if let Some(anchored) = read_registry_anchored_hwid(&machine_guid) {
        anchored
    } else if let Some(pd) = read_programdata_hardware_id() {
        pd
    } else if let Some(ad) = read_appdata_hardware_id() {
        ad
    } else if let Some(inst) = get_install_hardware_id_path()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .map(|s| s.trim().to_uppercase())
        .filter(|s| is_valid_canonical_hwid(s))
    {
        inst
    } else if let Some(db_id) = db
        .and_then(|d| d.get_setting("silicon_hardware_id").ok().flatten())
        .map(|s| s.trim().to_uppercase())
        .filter(|s| is_valid_canonical_hwid(s))
    {
        db_id
    } else {
        derive_silicon_hardware_id()
    };

    write_registry_anchored_hwid(&hwid, &machine_guid);
    if let Ok(prog_data) = std::env::var("ALLUSERSPROFILE") {
        let p = PathBuf::from(prog_data).join("Downex").join("hardware_id.dat");
        if let Some(parent) = p.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::write(&p, hwid.as_bytes());
    }

    let _ = CACHED_HWID.set(hwid.clone());
    hwid
}

/// Resolves or initializes the Silicon Hardware ID across anchored registry, files, and database
pub fn get_or_init_silicon_hardware_id(db: Option<&crate::db::DatabaseManager>) -> String {
    let hwid = resolve_or_anchor_hwid(db);

    // Save to files of install
    if let Some(p) = get_install_hardware_id_path() {
        if let Some(parent) = p.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::write(&p, hwid.as_bytes());
    }

    // Save to AppData
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        let sidecar = PathBuf::from(local_app).join("com.downex.manager").join("hardware_id.json");
        if let Some(parent) = sidecar.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let payload = serde_json::json!({
            "hardware_id": &hwid,
            "created_at": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs()
        });
        let _ = std::fs::write(&sidecar, serde_json::to_string_pretty(&payload).unwrap_or_default());
    }

    // Save to SQLite
    if let Some(db) = db {
        let _ = db.set_setting("silicon_hardware_id", &hwid);
        let _ = db.set_setting("installation_id", &hwid);
    }

    hwid
}

const REG_BAN_SUBKEY: &str = r"Software\Downex\SystemIntegrity";

fn compute_registry_ban_token(hwid: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(hwid.as_bytes());
    hasher.update(b"|BANNED|DOWNEX_REG_BAN_V1");
    format!("{:x}", hasher.finalize())
}

#[cfg(target_os = "windows")]
fn read_registry_ban() -> Option<String> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key = hkcu.open_subkey(REG_BAN_SUBKEY).ok()?;
    let state: String = key.get_value("State").ok()?;
    let expected = compute_registry_ban_token(&resolve_or_anchor_hwid(None));
    if state == expected {
        let reason: String = key
            .get_value("Reason")
            .unwrap_or_else(|_| "Hardware restriction enforced by ecosystem administrator.".to_string());
        Some(reason)
    } else {
        None
    }
}

#[cfg(not(target_os = "windows"))]
fn read_registry_ban() -> Option<String> {
    None
}

#[cfg(target_os = "windows")]
fn write_registry_ban(reason: &str) {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if let Ok((key, _)) = hkcu.create_subkey(REG_BAN_SUBKEY) {
        let token = compute_registry_ban_token(&resolve_or_anchor_hwid(None));
        let _ = key.set_value("State", &token);
        let _ = key.set_value("Reason", &reason);
    }
}

#[cfg(not(target_os = "windows"))]
fn write_registry_ban(_reason: &str) {}

#[cfg(target_os = "windows")]
fn clear_registry_ban() {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let _ = hkcu.delete_subkey_all(REG_BAN_SUBKEY);
}

#[cfg(not(target_os = "windows"))]
fn clear_registry_ban() {}

/// Checks whether this machine is actively hardware banned across all self-healing anchors + Registry
pub fn check_is_hardware_banned(db: Option<&crate::db::DatabaseManager>) -> bool {
    let mut is_banned = false;
    let mut any_missing = false;
    let mut ban_reason = String::from("Hardware restriction enforced by ecosystem administrator.");

    for path_opt in [
        get_install_ban_file_path(),
        get_programdata_ban_file_path(),
        get_appdata_ban_file_path(),
    ] {
        if let Some(p) = path_opt {
            if p.exists() {
                is_banned = true;
                if let Ok(r) = std::fs::read_to_string(&p) {
                    if !r.trim().is_empty() {
                        ban_reason = r.trim().to_string();
                    }
                }
            } else {
                any_missing = true;
            }
        }
    }

    if let Some(reg_reason) = read_registry_ban() {
        is_banned = true;
        if !reg_reason.trim().is_empty() {
            ban_reason = reg_reason.trim().to_string();
        }
    } else {
        any_missing = true;
    }

    // Anchor 5: SQLite Database setting
    if let Some(db) = db {
        if let Ok(Some(val)) = db.get_setting("is_hardware_banned") {
            if val.trim().eq_ignore_ascii_case("true") {
                is_banned = true;
            } else {
                any_missing = true;
            }
        } else {
            any_missing = true;
        }
    }

    if is_banned && any_missing {
        enforce_local_hardware_ban(&ban_reason, db);
    }

    is_banned
}

/// Enforces the hardware ban locally, writing locked files across all anchors + Registry
pub fn enforce_local_hardware_ban(reason: &str, db: Option<&crate::db::DatabaseManager>) {
    let reason_payload = if reason.trim().is_empty() {
        "Hardware restriction enforced by ecosystem administrator."
    } else {
        reason.trim()
    };

    for path_opt in [
        get_install_ban_file_path(),
        get_programdata_ban_file_path(),
        get_appdata_ban_file_path(),
    ] {
        if let Some(p) = path_opt {
            if let Some(parent) = p.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            #[cfg(target_os = "windows")]
            clear_file_readonly_system(&p);
            let _ = std::fs::write(&p, reason_payload.as_bytes());
            #[cfg(target_os = "windows")]
            set_file_readonly_system(&p);
        }
    }

    write_registry_ban(reason_payload);

    // Update SQLite
    if let Some(db) = db {
        let _ = db.set_setting("is_hardware_banned", "true");
        let _ = db.set_setting("hardware_ban_reason", reason_payload);
    }
}

/// Removes the ban markers across all anchors when an authenticated UNBAN arrives
pub fn lift_local_hardware_ban(db: Option<&crate::db::DatabaseManager>) {
    for path_opt in [
        get_install_ban_file_path(),
        get_programdata_ban_file_path(),
        get_appdata_ban_file_path(),
    ] {
        if let Some(p) = path_opt {
            #[cfg(target_os = "windows")]
            clear_file_readonly_system(&p);
            let _ = std::fs::remove_file(&p);
        }
    }

    clear_registry_ban();

    // Update SQLite
    if let Some(db) = db {
        let _ = db.set_setting("is_hardware_banned", "false");
        let _ = db.delete_setting("hardware_ban_reason");
    }
}

#[cfg(target_os = "windows")]
fn set_file_readonly_system(path: &Path) {
    use std::os::windows::ffi::OsStrExt;
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    unsafe {
        windows_sys::Win32::Storage::FileSystem::SetFileAttributesW(
            wide.as_ptr(),
            windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_READONLY
                | windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_SYSTEM
                | windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_HIDDEN,
        );
    }
}

#[cfg(target_os = "windows")]
fn clear_file_readonly_system(path: &Path) {
    use std::os::windows::ffi::OsStrExt;
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    unsafe {
        windows_sys::Win32::Storage::FileSystem::SetFileAttributesW(
            wide.as_ptr(),
            windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_NORMAL,
        );
    }
}
