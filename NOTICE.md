# Third-party components and filter lists

Sift itself is licensed under the GNU General Public License v3.0 (see [LICENSE](LICENSE)).
It uses the following work by others. Filter lists are downloaded from their sources when you
build; they are not stored in this repository. Licenses below are as published by each project;
the header of each list is authoritative.

## Software

| Component | Used for | License |
|---|---|---|
| [brave/adblock-rust](https://github.com/brave/adblock-rust) | Parsing filter lists and converting them to Safari content-blocker rules (`converter/`) | MPL-2.0 |
| [uBlock Origin](https://github.com/gorhill/uBlock) | Scriptlets, built from its source at build time | GPL-3.0 |
| [brave/adblock-resources](https://github.com/brave/adblock-resources) | Fallback scriptlets and redirect resources (many derived from uBlock Origin) | MPL-2.0 / GPL-3.0 |
| [serde](https://github.com/serde-rs/serde), [serde_json](https://github.com/serde-rs/json), [base64](https://github.com/marshallpierce/rust-base64) | Rust libraries used by the compiler | MIT / Apache-2.0 |

## Filter lists (`lists.conf`)

| List | Maintainer | License |
|---|---|---|
| uBlock filters, Privacy, Badware risks, Resource abuse, Unbreak, Quick fixes, Annoyances, Cookie notices | [uBlock Origin / uAssets](https://github.com/uBlockOrigin/uAssets) | GPL-3.0 |
| uBlock Origin Lite test filters | [uBOL-home](https://github.com/uBlockOrigin/uBOL-home) | GPL-3.0 |
| EasyList, EasyPrivacy, EasyList Cookie, Annoyances, Newsletters, Social, Chat, Notifications | [EasyList](https://easylist.to) | GPL-3.0 or CC BY-SA 3.0 |
| EasyList Germany | [EasyList Germany](https://easylist.to) | GPL-3.0 or CC BY-SA 3.0 |
| Adblock Warning Removal List (English, German) | [EasyList](https://github.com/easylist/antiadblockfilters) | GPL-3.0 or CC BY-SA 3.0 |
| HaGeZi Multi PRO mini | [HaGeZi](https://github.com/hagezi/dns-blocklists) | GPL-3.0 |
| Malicious URL Blocklist (URLhaus) | [malware-filter](https://gitlab.com/malware-filter/urlhaus-filter), data from abuse.ch URLhaus | See the list's header |
| Peter Lowe's Ad and tracking server list | [pgl.yoyo.org](https://pgl.yoyo.org/adservers/) | See its terms of use |
| `extra-filters/*.txt`, `my-filters.txt` | This project | GPL-3.0 |

Thanks to all of these maintainers. Problems with what a list blocks are best reported to the
list itself.
