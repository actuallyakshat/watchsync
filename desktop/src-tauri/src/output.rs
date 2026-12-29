//! Is sound coming out of speakers? Then the mic picks up the movie and
//! friends hear it twice, a moment late. Asked of CoreAudio directly.

/// Some(true): speakers (the Mac's own, a TV or display over HDMI or
/// DisplayPort, AirPlay). Some(false): headphones, Bluetooth, or USB (often
/// a headset). None: couldn't tell.
#[tauri::command]
pub fn output_is_speakers() -> Option<bool> {
    imp::output_is_speakers()
}

/// The name of the Mac's own mic, when the call should use it instead of the
/// default one: sound goes to a Bluetooth headset whose mic is the default.
/// Opening a Bluetooth mic switches the headset to its call mode, which
/// makes everything you hear (the movie, Spotify, friends) mono and
/// phone-quality for as long as the mic is open. None: use the default.
#[tauri::command]
pub fn built_in_mic_for_bluetooth() -> Option<String> {
    imp::built_in_mic_for_bluetooth()
}

/// The names of Bluetooth mics, to say what using one does to the sound.
#[tauri::command]
pub fn bluetooth_mics() -> Vec<String> {
    imp::bluetooth_mics()
}

/// A Bluetooth transport (Classic or LE).
pub fn is_bluetooth(transport: u32) -> bool {
    transport == fourcc(b"blue") || transport == fourcc(b"blea")
}

const fn fourcc(s: &[u8; 4]) -> u32 {
    u32::from_be_bytes(*s)
}

/// What a transport type and (for built-in outputs) data source mean.
pub fn is_speakers(transport: u32, data_source: Option<u32>) -> Option<bool> {
    match transport {
        t if t == fourcc(b"bltn") => Some(data_source != Some(fourcc(b"hdpn"))),
        t if t == fourcc(b"hdmi") || t == fourcc(b"dprt") || t == fourcc(b"airp") => Some(true),
        t if t == fourcc(b"blue") || t == fourcc(b"blea") || t == fourcc(b"usb ") => Some(false),
        _ => None,
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use super::fourcc;
    use std::ffi::c_void;

    #[repr(C)]
    struct Address {
        selector: u32,
        scope: u32,
        element: u32,
    }

    #[link(name = "CoreAudio", kind = "framework")]
    unsafe extern "C" {
        fn AudioObjectGetPropertyDataSize(
            object: u32,
            address: *const Address,
            qualifier_size: u32,
            qualifier: *const c_void,
            data_size: *mut u32,
        ) -> i32;
        fn AudioObjectGetPropertyData(
            object: u32,
            address: *const Address,
            qualifier_size: u32,
            qualifier: *const c_void,
            data_size: *mut u32,
            data: *mut c_void,
        ) -> i32;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFStringGetCString(s: *const c_void, buffer: *mut u8, size: isize, encoding: u32) -> u8;
        fn CFRelease(cf: *const c_void);
    }
    const UTF8: u32 = 0x0800_0100;

    const SYSTEM_OBJECT: u32 = 1;
    const MAIN_ELEMENT: u32 = 0;

    fn get_u32(object: u32, selector: &[u8; 4], scope: &[u8; 4]) -> Option<u32> {
        let address = Address {
            selector: fourcc(selector),
            scope: fourcc(scope),
            element: MAIN_ELEMENT,
        };
        let mut value: u32 = 0;
        let mut size = std::mem::size_of::<u32>() as u32;
        // SAFETY: a u32 out-parameter of the size we pass, for properties
        // whose value is a UInt32 (device ids, four-char codes).
        let status = unsafe {
            AudioObjectGetPropertyData(
                object,
                &address,
                0,
                std::ptr::null(),
                &mut size,
                (&mut value as *mut u32).cast(),
            )
        };
        (status == 0).then_some(value)
    }

    fn address(selector: &[u8; 4], scope: &[u8; 4]) -> Address {
        Address {
            selector: fourcc(selector),
            scope: fourcc(scope),
            element: MAIN_ELEMENT,
        }
    }

    fn size_of(object: u32, selector: &[u8; 4], scope: &[u8; 4]) -> Option<u32> {
        let mut size = 0;
        // SAFETY: only writes the size of the property's value.
        let status = unsafe { AudioObjectGetPropertyDataSize(object, &address(selector, scope), 0, std::ptr::null(), &mut size) };
        (status == 0).then_some(size)
    }

    fn devices() -> Vec<u32> {
        let Some(size) = size_of(SYSTEM_OBJECT, b"dev#", b"glob") else {
            return Vec::new();
        };
        let mut ids = vec![0u32; size as usize / std::mem::size_of::<u32>()];
        let mut size = (ids.len() * std::mem::size_of::<u32>()) as u32;
        // SAFETY: an array of device ids, as large as we say it is.
        let status = unsafe {
            AudioObjectGetPropertyData(SYSTEM_OBJECT, &address(b"dev#", b"glob"), 0, std::ptr::null(), &mut size, ids.as_mut_ptr().cast())
        };
        if status != 0 {
            return Vec::new();
        }
        ids.truncate(size as usize / std::mem::size_of::<u32>());
        ids
    }

    /// The device's name, as WebKit labels it.
    fn name(device: u32) -> Option<String> {
        let mut cf: *const c_void = std::ptr::null();
        let mut size = std::mem::size_of::<*const c_void>() as u32;
        // SAFETY: the name is a CFStringRef we own and release below.
        let status = unsafe {
            AudioObjectGetPropertyData(device, &address(b"lnam", b"glob"), 0, std::ptr::null(), &mut size, (&mut cf as *mut *const c_void).cast())
        };
        if status != 0 || cf.is_null() {
            return None;
        }
        let mut buf = [0u8; 512];
        // SAFETY: `cf` is a valid CFString; the buffer is as large as we say.
        let ok = unsafe { CFStringGetCString(cf, buf.as_mut_ptr(), buf.len() as isize, UTF8) } != 0;
        // SAFETY: we own `cf` (CoreAudio returns names retained).
        unsafe { CFRelease(cf) };
        let end = buf.iter().position(|b| *b == 0)?;
        ok.then(|| String::from_utf8_lossy(&buf[..end]).into_owned())
    }

    fn has_input(device: u32) -> bool {
        size_of(device, b"stm#", b"inpt").is_some_and(|s| s > 0)
    }

    pub fn bluetooth_mics() -> Vec<String> {
        devices()
            .into_iter()
            .filter(|d| has_input(*d) && get_u32(*d, b"tran", b"glob").is_some_and(super::is_bluetooth))
            .filter_map(name)
            .collect()
    }

    pub fn built_in_mic_for_bluetooth() -> Option<String> {
        let default = |selector| get_u32(SYSTEM_OBJECT, selector, b"glob").filter(|d| *d != 0);
        let transport = |device| get_u32(device, b"tran", b"glob").unwrap_or(0);
        let output = default(b"dOut")?;
        let input = default(b"dIn ")?;
        if !super::is_bluetooth(transport(output)) || !super::is_bluetooth(transport(input)) {
            return None;
        }
        let built_in = devices()
            .into_iter()
            .find(|d| transport(*d) == fourcc(b"bltn") && has_input(*d))?;
        name(built_in)
    }

    pub fn output_is_speakers() -> Option<bool> {
        let device = get_u32(SYSTEM_OBJECT, b"dOut", b"glob").filter(|d| *d != 0)?;
        let transport = get_u32(device, b"tran", b"glob")?;
        let source = get_u32(device, b"ssrc", b"outp");
        super::is_speakers(transport, source)
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    pub fn output_is_speakers() -> Option<bool> {
        None
    }
    pub fn built_in_mic_for_bluetooth() -> Option<String> {
        None
    }
    pub fn bluetooth_mics() -> Vec<String> {
        Vec::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn speakers_are_told_from_headphones() {
        let builtin = fourcc(b"bltn");
        assert_eq!(is_speakers(builtin, Some(fourcc(b"ispk"))), Some(true));
        assert_eq!(is_speakers(builtin, Some(fourcc(b"hdpn"))), Some(false));
        assert_eq!(is_speakers(builtin, None), Some(true));
        assert_eq!(is_speakers(fourcc(b"hdmi"), None), Some(true));
        assert_eq!(is_speakers(fourcc(b"blue"), None), Some(false));
        assert_eq!(is_speakers(fourcc(b"virt"), None), None);
    }

    #[test]
    fn bluetooth_is_told_apart() {
        assert!(is_bluetooth(fourcc(b"blue")));
        assert!(is_bluetooth(fourcc(b"blea")));
        assert!(!is_bluetooth(fourcc(b"usb ")));
        assert!(!is_bluetooth(fourcc(b"bltn")));
    }

    #[test]
    fn this_mac_answers() {
        // Whatever it's plugged into, CoreAudio should know the output.
        #[cfg(target_os = "macos")]
        println!("speakers: {:?}", output_is_speakers());
        #[cfg(target_os = "macos")]
        println!("built-in mic for bluetooth: {:?}", built_in_mic_for_bluetooth());
        #[cfg(target_os = "macos")]
        println!("bluetooth mics: {:?}", bluetooth_mics());
    }
}
