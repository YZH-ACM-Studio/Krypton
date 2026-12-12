import { SettingModel } from 'hydrooj';
import { EXTERNAL_RATING_ACCOUNT_KEYS } from './types';

const Setting = SettingModel.Setting;

/**
 * Client-writable Hydro account fields for CF / Nowcoder identity and
 * per-site public display. Rating / fetchedAt / lastError are server
 * snapshots in model.ts and must not be registered as user settings.
 *
 * Flag 0 keeps them on the account form and off both User.serialize
 * pick-lists. FLAG_PRIVATE would leak handles to default students with
 * PERM_VIEW_USER_PRIVATE_INFO; FLAG_HIDDEN hides the account form;
 * FLAG_PUBLIC is forbidden. Missing public switches stay false.
 */
export const EXTERNAL_RATING_ACCOUNT_SETTINGS = [
    Setting(
        'setting_info',
        EXTERNAL_RATING_ACCOUNT_KEYS.codeforces.handle,
        '',
        'text',
        'Codeforces Handle',
        'Codeforces handle. Leave blank to clear.',
        0,
    ),
    Setting(
        'setting_info',
        EXTERNAL_RATING_ACCOUNT_KEYS.nowcoder.handle,
        '',
        'text',
        'Nowcoder Username',
        'Nowcoder username. Leave blank to clear.',
        0,
    ),
    Setting(
        'setting_info',
        EXTERNAL_RATING_ACCOUNT_KEYS.codeforces.publicShow,
        false,
        'boolean',
        'Public Codeforces Rating',
        'If enabled, public profile and ranking may show this Codeforces rating. Default off.',
        0,
    ),
    Setting(
        'setting_info',
        EXTERNAL_RATING_ACCOUNT_KEYS.nowcoder.publicShow,
        false,
        'boolean',
        'Public Nowcoder Rating',
        'If enabled, public profile and ranking may show this Nowcoder rating. Default off.',
        0,
    ),
];
