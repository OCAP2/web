// OCAP2 Web — Slim Munitions & Ballistics ClassDumper
// Exports optional explosive blast metadata and/or bullet/munition ballistic
// speeds from CfgAmmo, CfgMagazines, and slim CfgWeapons magazine links for
// OCAP2 Web's optional munitions-catalogs/ folder.
//
// Parameters:
//   _outputMode        - "clipboard" (fast, auto-falls back to .rpt if > 8 MB) or "rpt"
//   _includeExplosives - true to export explosive/ordnance blast & frag metadata
//   _includeBallistics - true to export bullet/munition muzzle speeds, airFriction, and weapon links
params [
    ["_outputMode", "clipboard", [""]],
    ["_includeExplosives", true, [true]],
    ["_includeBallistics", true, [true]]
];
private _useClipboard = (toLower _outputMode) isNotEqualTo "rpt";

if (!_includeExplosives && {!_includeBallistics}) exitWith {
    hint "OCAP ClassDumper: Enable at least one of explosives or ballistics.";
};

if (missionNamespace getVariable ["OCAP_ClassDumper_running", false]) exitWith {
    hint "OCAP ClassDumper: Export is already running!";
    systemChat "OCAP ClassDumper: Export is already running!";
};
OCAP_ClassDumper_running = true;

// Set true to also include abstract *Core/*Base CfgAmmo classes.
private _includeHiddenClasses = false;
private _chunkSize = 2500;
private _rptChunkSize = 1000;
// Arma 3 SQF strings / joinString cap near 10 MB; leave headroom for UTF-8.
private _maxClipboardChars = 8000000;

private _startTime = diag_tickTime;
private _modeLabel = if (_useClipboard) then { "Clipboard (fast)" } else { "RPT log" };
hintSilent format ["OCAP ClassDumper: Exporting munitions [%1]...", _modeLabel];
systemChat format ["OCAP ClassDumper: Exporting munitions [%1]...", _modeLabel];

// Fast-path + HashMap-cached JSON string serializer.
private _jsonStrCache = createHashMap;
private _fnc_escapeJsonSlow = {
    params ["_str"];
    private _out = [];
    {
        switch (true) do {
            case (_x == 92): { _out pushBack 92; _out pushBack 92; };
            case (_x == 34): { _out pushBack 92; _out pushBack 34; };
            case (_x == 10): { _out pushBack 92; _out pushBack 110; };
            case (_x == 13): { };
            case (_x == 9):  { _out pushBack 92; _out pushBack 116; };
            case (_x < 32):  { };
            default { _out pushBack _x; };
        };
    } forEach (toArray _str);
    toString _out
};

private _fnc_jsonStr = {
    params ["_val"];
    if !(_val isEqualType "") then { _val = str _val; };
    private _cached = _jsonStrCache get _val;
    if (!isNil "_cached") exitWith { _cached };
    private _escaped = if (_val regexMatch "[A-Za-z0-9_ .,:;/-]*") then {
        _val
    } else {
        [_val] call _fnc_escapeJsonSlow
    };
    private _quoted = """" + _escaped + """";
    _jsonStrCache set [_val, _quoted];
    _quoted
};

private _fnc_jsonStrArray = {
    params ["_arr"];
    if (_arr isEqualTo []) exitWith { "[]" };
    private _parts = _arr apply {
        private _c = _jsonStrCache get _x;
        if (!isNil "_c") then { _c } else { [_x] call _fnc_jsonStr }
    };
    "[" + (_parts joinString ",") + "]"
};

private _outLines = [];
private _outClipChars = 0;
private _emitCounter = 0;
private _fnc_emitJson = {
    params ["_json"];
    _outLines pushBack _json;
    _outClipChars = _outClipChars + (count _json) + 9;
};

private _fnc_emitRptRecord = {
    params ["_json"];
    _emitCounter = _emitCounter + 1;
    private _len = count _json;
    if (_len <= 750) exitWith {
        diag_log text ("A3DUMP|" + _json);
    };
    private _partLen = 650;
    private _total = ceil (_len / _partLen);
    for "_idx" from 0 to (_total - 1) do {
        private _start = _idx * _partLen;
        private _chunk = _json select [_start, _partLen];
        diag_log text format ["A3DUMP_PART|%1|%2|%3|%4", _emitCounter, _idx, _total, _chunk];
    };
};

private _modNameCache = createHashMap;
private _fnc_getModInfo = {
    params ["_cfg"];
    private _modDir = configSourceMod _cfg;
    if (_modDir isEqualTo "") exitWith { ["", "Arma 3"] };
    private _cached = _modNameCache getOrDefault [_modDir, ""];
    if (_cached isEqualTo "") then {
        private _params = modParams [_modDir, ["name"]];
        _cached = _params param [0, _modDir];
        if (_cached isEqualTo "") then { _cached = _modDir; };
        _modNameCache set [_modDir, _cached];
    };
    [_modDir, _cached]
};

// Extract optional ACE3 fragmentation parameters from CfgAmmo when present.
private _fnc_getAceFragJson = {
    params ["_cfg"];
    private _enabled = getNumber (_cfg >> "ace_frag_enabled");
    private _force = getNumber (_cfg >> "ace_frag_force");
    private _skip = getNumber (_cfg >> "ace_frag_skip");
    private _metal = getNumber (_cfg >> "ace_frag_metal");
    private _charge = getNumber (_cfg >> "ace_frag_charge");
    private _gurneyC = getNumber (_cfg >> "ace_frag_gurney_c");
    private _gurneyK = getNumber (_cfg >> "ace_frag_gurney_k");
    if (_enabled == 0 && {_force == 0} && {_skip == 0} && {_metal == 0} && {_charge == 0} && {_gurneyC == 0} && {_gurneyK == 0}) exitWith {
        "null"
    };
    format [
        "{""enabled"":%1,""force"":%2,""skip"":%3,""metal"":%4,""charge"":%5,""gurney_c"":%6,""gurney_k"":%7}",
        _enabled, _force, _skip, _metal, _charge, _gurneyC, _gurneyK
    ]
};

// Cached CfgAmmo metadata shared between CfgAmmo and CfgMagazines passes.
private _ammoInfoCache = createHashMap;
private _fnc_getAmmoInfo = {
    params ["_ammo"];
    if (_ammo isEqualTo "") exitWith { ["", "", 0, 0, 0, 0, 0, "", 0, 0] };
    private _cached = _ammoInfoCache get _ammo;
    if (!isNil "_cached") exitWith { _cached };
    private _ammoCfg = configFile >> "CfgAmmo" >> _ammo;
    private _res = if (!isClass _ammoCfg) then {
        ["", "", 0, 0, 0, 0, 0, "", 0, 0]
    } else {
        private _ammoSim = getText (_ammoCfg >> "simulation");
        private _submunition = getText (_ammoCfg >> "submunitionAmmo");
        private _hit = getNumber (_ammoCfg >> "hit");
        private _indirect = getNumber (_ammoCfg >> "indirectHit");
        private _indirectRange = getNumber (_ammoCfg >> "indirectHitRange");
        private _caliber = getNumber (_ammoCfg >> "caliber");
        private _explosive = getNumber (_ammoCfg >> "explosive");
        private _typicalSpeed = getNumber (_ammoCfg >> "typicalSpeed");
        private _airFriction = getNumber (_ammoCfg >> "airFriction");
        private _color = "";
        if (getNumber (_ammoCfg >> "nvgOnly") == 1 || {(toLower _ammoSim) isEqualTo "shotnvgmarker"}) then {
            _color = "ir";
        } else {
            private _rgb = getArray (_ammoCfg >> "smokeColor");
            if (_rgb isEqualTo []) then { _rgb = getArray (_ammoCfg >> "lightColor"); };
            if (count _rgb >= 3) then {
                private _r = _rgb # 0;
                private _g = _rgb # 1;
                private _b = _rgb # 2;
                if (_r isEqualType 0 && {_g isEqualType 0} && {_b isEqualType 0}) then {
                    _color = switch (true) do {
                        case (_r >= 0.7 && {_g >= 0.7} && {_b >= 0.7}): { "white" };
                        case (_r >= 0.6 && {_g >= 0.35} && {_b < 0.25}): { "orange" };
                        case (_r >= 0.6 && {_g >= 0.6} && {_b < 0.3}): { "yellow" };
                        case (_r >= 0.6 && {_b >= 0.5} && {_g < 0.35}): { "purple" };
                        case (_r > (_g * 1.5) && {_r > (_b * 1.5)}): { "red" };
                        case (_g > (_r * 1.35) && {_g > (_b * 1.35)}): { "green" };
                        case (_b > (_r * 1.35) && {_b > (_g * 1.35)}): { "blue" };
                        default { "" };
                    };
                };
            };
        };
        [_ammoSim, _submunition, _hit, _indirect, _indirectRange, _caliber, _explosive, _color, _typicalSpeed, _airFriction]
    };
    _ammoInfoCache set [_ammo, _res];
    _res
};

// Emit dump metadata header.
isNil {
    private _modsInfo = getLoadedModsInfo;
    private _loadedModNames = _modsInfo apply { _x param [0, ""] };
    private _loadedModDetail = _modsInfo apply {
        format [
            "{""name"":%1,""dir"":%2,""is_default"":%3,""is_official"":%4}",
            [_x param [0, ""]] call _fnc_jsonStr,
            [_x param [1, ""]] call _fnc_jsonStr,
            if (_x param [2, false]) then { "true" } else { "false" },
            if (_x param [3, false]) then { "true" } else { "false" }
        ]
    };
    private _metaLine = format [
        "{""record_type"":""meta"",""schema"":""ocap-munitions-dump-v1"",""include_explosives"":%6,""include_ballistics"":%7,""game_version"":%1,""world"":%2,""language"":%3,""loaded_mods"":%4,""loaded_mods_detail"":[%5]}",
        [format ["%1.%2", productVersion # 2, productVersion # 3]] call _fnc_jsonStr,
        [worldName] call _fnc_jsonStr,
        [language] call _fnc_jsonStr,
        [_loadedModNames] call _fnc_jsonStrArray,
        _loadedModDetail joinString ",",
        if (_includeExplosives) then { "true" } else { "false" },
        if (_includeBallistics) then { "true" } else { "false" }
    ];
    [_metaLine] call _fnc_emitJson;
};

private _skippedHidden = 0;
private _dumpedAmmo = createHashMap;

// --- CfgAmmo -------------------------------------------------------------------------------------
private _ammoPred = if (_includeExplosives && {_includeBallistics}) then {
    "(getNumber (_x >> 'indirectHitRange') > 0) || {getNumber (_x >> 'indirectHit') > 0} || {getNumber (_x >> 'explosive') > 0} || {getNumber (_x >> 'typicalSpeed') > 0} || {!((toLower getText (_x >> 'simulation')) in ['', 'none', 'shotcm', 'laserdesignate'])}"
} else {
    if (_includeExplosives) then {
        "(getNumber (_x >> 'indirectHitRange') > 0) || {getNumber (_x >> 'indirectHit') > 0} || {getNumber (_x >> 'explosive') > 0} || {!((toLower getText (_x >> 'simulation')) in ['', 'none', 'shotbullet', 'shotspread', 'shotcm', 'laserdesignate'])}"
    } else {
        "getNumber (_x >> 'typicalSpeed') > 0"
    }
};
private _ammoClasses = _ammoPred configClasses (configFile >> "CfgAmmo");
private _ammoTotal = count _ammoClasses;
private _ammoCount = 0;

for "_offset" from 0 to (_ammoTotal - 1) step _chunkSize do {
    hintSilent format ["OCAP ClassDumper: CfgAmmo (%1 / %2)...", _offset, _ammoTotal];
    isNil {
        private _end = (_offset + _chunkSize - 1) min (_ammoTotal - 1);
        for "_i" from _offset to _end do {
            private _cfg = _ammoClasses # _i;
            private _cls = configName _cfg;
            if (!_includeHiddenClasses && {(toLower _cls) regexMatch ".*(core|base)"}) then {
                _skippedHidden = _skippedHidden + 1;
                continue;
            };

            private _defaultMagazine = getText (_cfg >> "defaultMagazine");
            private _displayName = getText (_cfg >> "displayName");
            if (_displayName isEqualTo "" && {_defaultMagazine isNotEqualTo ""}) then {
                private _magCfg = configFile >> "CfgMagazines" >> _defaultMagazine;
                if (isClass _magCfg) then {
                    _displayName = getText (_magCfg >> "displayName");
                };
            };
            private _modInfo = [_cfg] call _fnc_getModInfo;
            private _ammoInfo = [_cls] call _fnc_getAmmoInfo;
            private _aceFrag = if (_includeExplosives) then { [_cfg] call _fnc_getAceFragJson } else { "null" };
            private _dangerRadius = if (_includeExplosives) then { getNumber (_cfg >> "dangerRadiusHit") } else { 0 };
            private _suppressionRadius = if (_includeExplosives) then { getNumber (_cfg >> "suppressionRadiusHit") } else { 0 };

            private _line = format [
                "{""record_type"":""entry"",""source_config"":""CfgAmmo"",""classname"":%1,""display_name"":%2,""mod_dir"":%3,""mod_name"":%4,""addons"":%5,""ammo_sim"":%6,""submunition"":%7,""ammo_hit"":%8,""ammo_indirect_hit"":%9,""ammo_indirect_range"":%10,""ammo_caliber"":%11,""ammo_explosive"":%12,""ammo_color"":%13,""mine_trigger"":%14,""default_magazine"":%15,""danger_radius_hit"":%16,""suppression_radius_hit"":%17,""typical_speed"":%18,""air_friction"":%19,""ace_frag"":%20}",
                [_cls] call _fnc_jsonStr,
                [_displayName] call _fnc_jsonStr,
                [_modInfo # 0] call _fnc_jsonStr,
                [_modInfo # 1] call _fnc_jsonStr,
                [configSourceAddonList _cfg] call _fnc_jsonStrArray,
                [_ammoInfo # 0] call _fnc_jsonStr,
                [_ammoInfo # 1] call _fnc_jsonStr,
                _ammoInfo # 2,
                _ammoInfo # 3,
                _ammoInfo # 4,
                _ammoInfo # 5,
                _ammoInfo # 6,
                [_ammoInfo # 7] call _fnc_jsonStr,
                [getText (_cfg >> "mineTrigger")] call _fnc_jsonStr,
                [_defaultMagazine] call _fnc_jsonStr,
                _dangerRadius,
                _suppressionRadius,
                if (_includeBallistics) then { _ammoInfo # 8 } else { 0 },
                if (_includeBallistics) then { _ammoInfo # 9 } else { 0 },
                _aceFrag
            ];
            [_line] call _fnc_emitJson;
            _dumpedAmmo set [toLower _cls, true];
            _ammoCount = _ammoCount + 1;
        };
    };
    sleep 0.001;
};

// --- CfgMagazines --------------------------------------------------------------------------------
private _magPred = "getText (_x >> 'ammo') != '' && {getText (_x >> 'displayName') != ''}";
private _magClasses = _magPred configClasses (configFile >> "CfgMagazines");
private _magTotal = count _magClasses;
private _magCount = 0;
private _magItemTypeCache = createHashMap;

for "_offset" from 0 to (_magTotal - 1) step _chunkSize do {
    hintSilent format ["OCAP ClassDumper: CfgMagazines (%1 / %2)...", _offset, _magTotal];
    isNil {
        private _end = (_offset + _chunkSize - 1) min (_magTotal - 1);
        for "_i" from _offset to _end do {
            private _cfg = _magClasses # _i;
            private _ammo = getText (_cfg >> "ammo");
            private _initSpeed = if (_includeBallistics) then { getNumber (_cfg >> "initSpeed") } else { 0 };
            if (!((toLower _ammo) in _dumpedAmmo) && {!(_includeBallistics && {_initSpeed > 0})}) then { continue };

            private _cls = configName _cfg;
            private _displayName = getText (_cfg >> "displayName");
            private _modInfo = [_cfg] call _fnc_getModInfo;
            private _magType = getNumber (_cfg >> "type");
            private _magSim = getText (_cfg >> "simulation");
            private _typeKey = format ["%1|%2|%3", _magType, _magSim, _ammo];
            private _itemTypeArr = _magItemTypeCache get _typeKey;
            if (isNil "_itemTypeArr") then {
                _itemTypeArr = [_cls] call BIS_fnc_itemType;
                _magItemTypeCache set [_typeKey, _itemTypeArr];
            };
            private _itemSubcat = _itemTypeArr param [1, ""];
            private _picture = getText (_cfg >> "picture");
            private _ammoInfo = [_ammo] call _fnc_getAmmoInfo;

            private _line = format [
                "{""record_type"":""entry"",""source_config"":""CfgMagazines"",""classname"":%1,""display_name"":%2,""mod_dir"":%3,""mod_name"":%4,""addons"":%5,""item_subcategory"":%6,""ammo"":%7,""picture"":%8,""init_speed"":%9,""ammo_sim"":%10,""submunition"":%11,""ammo_hit"":%12,""ammo_indirect_hit"":%13,""ammo_indirect_range"":%14,""ammo_caliber"":%15,""ammo_explosive"":%16,""ammo_color"":%17}",
                [_cls] call _fnc_jsonStr,
                [_displayName] call _fnc_jsonStr,
                [_modInfo # 0] call _fnc_jsonStr,
                [_modInfo # 1] call _fnc_jsonStr,
                [configSourceAddonList _cfg] call _fnc_jsonStrArray,
                [_itemSubcat] call _fnc_jsonStr,
                [_ammo] call _fnc_jsonStr,
                [_picture] call _fnc_jsonStr,
                _initSpeed,
                [_ammoInfo # 0] call _fnc_jsonStr,
                [_ammoInfo # 1] call _fnc_jsonStr,
                _ammoInfo # 2,
                _ammoInfo # 3,
                _ammoInfo # 4,
                _ammoInfo # 5,
                _ammoInfo # 6,
                [_ammoInfo # 7] call _fnc_jsonStr
            ];
            [_line] call _fnc_emitJson;
            _magCount = _magCount + 1;
        };
    };
    sleep 0.001;
};

// --- Slim CfgWeapons links (only when ballistics export is enabled) ------------------------------
// Exports only classname, display_name, and compatible magazines so OCAP can link
// player weapon loadouts and hit/kill weapon names to their muzzle velocity.
private _weapCount = 0;
if (_includeBallistics) then {
    private _weapPred = "getNumber (_x >> 'scope') >= 2 && {getText (_x >> 'displayName') != ''} && {getNumber (_x >> 'type') in [1, 2, 4, 65536]}";
    private _weapClasses = _weapPred configClasses (configFile >> "CfgWeapons");
    private _weapTotal = count _weapClasses;
    for "_offset" from 0 to (_weapTotal - 1) step _chunkSize do {
        hintSilent format ["OCAP ClassDumper: CfgWeapons (%1 / %2)...", _offset, _weapTotal];
        isNil {
            private _end = (_offset + _chunkSize - 1) min (_weapTotal - 1);
            for "_i" from _offset to _end do {
                private _cfg = _weapClasses # _i;
                private _cls = configName _cfg;
                // Primary muzzle only (covers both direct magazines and magazineWell without
                // linking under-barrel grenade-launcher rounds to the rifle itself).
                private _mags = compatibleMagazines [_cls, "this"];
                if (_mags isEqualTo []) then { continue };

                private _displayName = getText (_cfg >> "displayName");
                private _initSpeed = getNumber (_cfg >> "initSpeed");
                private _line = format [
                    "{""record_type"":""entry"",""source_config"":""CfgWeapons"",""classname"":%1,""display_name"":%2,""init_speed"":%3,""magazines"":%4}",
                    [_cls] call _fnc_jsonStr,
                    [_displayName] call _fnc_jsonStr,
                    _initSpeed,
                    [_mags] call _fnc_jsonStrArray
                ];
                [_line] call _fnc_emitJson;
                _weapCount = _weapCount + 1;
            };
        };
        sleep 0.001;
    };
};

// --- Emit output ---------------------------------------------------------------------------------
private _clipCopied = false;
private _elapsed = (diag_tickTime - _startTime) toFixed 2;
private _doneJson = format [
    "{""record_type"":""done"",""elapsed_seconds"":%1,""ammo_count"":%2,""magazine_count"":%3,""weapon_count"":%4,""skipped_hidden"":%5}",
    _elapsed, _ammoCount, _magCount, _weapCount, _skippedHidden
];

if (_useClipboard && {_outClipChars <= _maxClipboardChars}) then {
    hintSilent "OCAP ClassDumper: Copying munitions export to Clipboard...";
    isNil {
        private _clipLines = (_outLines + [_doneJson]) apply { "A3DUMP|" + _x };
        private _joined = _clipLines joinString endl;
        if (!isNil "_joined" && {_joined isNotEqualTo ""}) then {
            copyToClipboard _joined;
            _clipCopied = true;
        };
    };
    if (_clipCopied) then {
        _elapsed = (diag_tickTime - _startTime) toFixed 2;
        diag_log text format ["OCAP ClassDumper: Clipboard export finished in %1s (%2 lines).", _elapsed, (count _outLines) + 1];
    };
};

if (!_clipCopied) then {
    if (_useClipboard) then {
        _modeLabel = if (_outClipChars > _maxClipboardChars) then {
            "RPT log (auto: >8 MB)"
        } else {
            "RPT log (clipboard fallback)"
        };
    };
    private _lineTotal = count _outLines;
    for "_offset" from 0 to (_lineTotal - 1) step _rptChunkSize do {
        hintSilent format ["OCAP ClassDumper: Writing to .rpt log (%1 / %2)...", _offset, _lineTotal];
        isNil {
            private _end = (_offset + _rptChunkSize - 1) min (_lineTotal - 1);
            for "_i" from _offset to _end do {
                [_outLines # _i] call _fnc_emitRptRecord;
            };
        };
        sleep 0.001;
    };
    _elapsed = (diag_tickTime - _startTime) toFixed 2;
    [_doneJson] call _fnc_emitRptRecord;
    diag_log text format ["OCAP ClassDumper: RPT export finished in %1s (%2 records).", _elapsed, _lineTotal + 1];
};

OCAP_ClassDumper_running = false;

private _nextStep = if (_clipCopied) then {
    "Copied to Clipboard! Save it as e.g. my-modpack.txt inside munitions-catalogs/ (or run: ocap-webserver munitions import -o munitions-catalogs/my-modpack.json my-modpack.txt)."
} else {
    "Written to .rpt log! Copy the .rpt into munitions-catalogs/ (or run: ocap-webserver munitions import -o munitions-catalogs/my-modpack.json <file>.rpt)."
};

private _summary = format [
    "OCAP Munitions ClassDumper Complete in %1s [%6]!\nLanguage: %5\nCfgAmmo: %2\nCfgMagazines: %3\nCfgWeapons: %4\nSkipped hidden: %7\n\n%8",
    _elapsed,
    _ammoCount,
    _magCount,
    _weapCount,
    language,
    _modeLabel,
    _skippedHidden,
    _nextStep
];
hint _summary;
systemChat format ["OCAP ClassDumper: Export complete in %1s (%2). %3", _elapsed, _modeLabel, _nextStep];
