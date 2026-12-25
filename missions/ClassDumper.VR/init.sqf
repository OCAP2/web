player addAction [
    "<t color='#00FF00'>Dump Munitions + Ballistics (Fast -> Clipboard)</t>",
    {
        ["clipboard", true, true] spawn compile preprocessFileLineNumbers "export_munitions.sqf";
    },
    nil,
    1.6,
    true,
    true,
    "",
    "true"
];

player addAction [
    "<t color='#66CCFF'>Dump Explosives Only (Clipboard)</t>",
    {
        ["clipboard", true, false] spawn compile preprocessFileLineNumbers "export_munitions.sqf";
    },
    nil,
    1.5,
    true,
    true,
    "",
    "true"
];

player addAction [
    "<t color='#99FF99'>Dump Bullet Speeds / Ballistics Only (Clipboard)</t>",
    {
        ["clipboard", false, true] spawn compile preprocessFileLineNumbers "export_munitions.sqf";
    },
    nil,
    1.4,
    true,
    true,
    "",
    "true"
];

player addAction [
    "<t color='#FFCC00'>Dump Munitions + Ballistics (to RPT Log)</t>",
    {
        ["rpt", true, true] spawn compile preprocessFileLineNumbers "export_munitions.sqf";
    },
    nil,
    1.3,
    true,
    true,
    "",
    "true"
];

[] spawn {
    sleep 2;
    hint "OCAP Munitions ClassDumper Ready.\nStarting fast export (Explosives + Ballistics) to Clipboard in 3 seconds...\nYou can also choose Explosives-only, Ballistics-only, or RPT mode from the scroll menu.";
    sleep 3;
    ["clipboard", true, true] spawn compile preprocessFileLineNumbers "export_munitions.sqf";
};
