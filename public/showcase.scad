/*
@customizer
{
    "metadata": {
        "title": "Example Object",
        "author": "Lixquid",
        "license": "CC0",
        "description": "A perforated plate exercising every parameter type and widget of the embedded customizer.\nNewlines are supported."
    },
    "parameterSets": {
        "sample": {
            "!metadata": {
                "description": "A hexagonal plate with three holes and a label bump."
            },
            "diameter": 16,
            "thickness": 4,
            "corners": 6,
            "count": 3,
            "hole": true,
            "show_label": true,
            "finish": "satin",
            "offset": "[0, 0]"
        },
        "coaster": {
            "!metadata": {
                "description": "A thin round coaster with five holes."
            },
            "diameter": 20,
            "thickness": 2,
            "corners": 8,
            "count": 5,
            "hole": true,
            "show_label": false,
            "offset": "[0, 0]"
        },
        "prism": {
            "!metadata": {
                "description": "A chunky triangular prism with no holes."
            },
            "diameter": 20,
            "thickness": 10,
            "corners": 3,
            "count": 1,
            "hole": false,
            "show_label": false,
            "scale": "[1.5, 1]"
        }
    },
    "params": {
        "thickness":  { "type": "number", "unit": "mm", "min": 1, "max": 10,
                        "description": "Plate thickness (description overridden by params)" },
        "diameter":   { "type": "number", "unit": "mm", "min": 6, "max": 24 },
        "corners":    { "type": "number" },
        "count":      { "type": "number", "widget": "slider", "min": 1, "max": 8 },
        "hole":       { "type": "bool" },
        "offset":     { "type": "vector", "unit": "mm", "default": [0, 0],
                        "min": -20, "max": 20, "steps": [5, 0.5] },
        "scale":      { "type": "vector", "step": 0.25 },
        "label":      { "type": "string", "maxLength": 16 },
        "finish":     { "type": "string",
                        "options": [ "matte", { "value": "satin", "label": "Satin" }, "glossy" ] },
        "message":    { "type": "string",
                        "options": [ "hello", { "value": "ahoy", "label": "Ahoy" } ] },
        "secret":     { "type": "number", "hidden": false, "default": 42, "min": 0, "max": 100 },
        "debug":      { "type": "bool", "hidden": true },
        "flange":     { "type": "bool", "group": "Advanced" }
    }
}
*/

$fn = 64;

// Plate thickness in millimetres.
thickness = 2.4; // .5

// Number of sides of the plate outline.
corners = 6; // [3:Triangle, 4:Square, 5:Pentagon, 6:Hexagon, 8:Octagon]

// Number of holes, turned into a slider by params.
count = 3;

// Cut holes through the plate.
hole = true;

// Hole grid centre, with a typed default and per-element steps from params.
offset = [0, 0];

// Non-uniform scale of the plate, uniform step from params.
scale = [1, 1]; // [0:5]

// Hidden by params (hidden: true).
debug = false;

/* [Global] */

// Plate diameter; params tighten the comment-derived range.
diameter = 12; // [4:0.5:30]

// Show a bump marking the "front" of the plate.
show_label = true;

// Moved into the "Advanced" tab by params (group).
flange = false;

/* [Style] */

// Textbox with its length overridden by params.
label = "widget"; // 12

// String dropdown; options come from params.
finish = "matte"; // [matte, glossy]

// Plain textbox turned into a dropdown by params options.
message = "hello";

/* [Hidden] */

// Un-hidden by params (hidden: false), with a typed default from params.
secret = 42;

echo(str("finish: ", finish, ", message: ", message, ", label: ", label, ", secret: ", secret));

scale([scale[0], scale[1], 1]) difference() {
        linear_extrude(thickness) circle(d=diameter, $fn=corners);
        if (hole) {
            for (i = [0:count - 1])
                translate([offset[0] + (i - (count - 1) / 2) * 8, offset[1], 0])
                    cylinder(h=thickness + 2, r=2, center=true);
        }
    }

if (show_label)
    translate([diameter / 2 + 2, 0, 0])
        cylinder(h=thickness, r=2);

if (flange)
    translate([0, 0, thickness])
        cylinder(h=2, d=diameter / 4);

if (debug)
    echo("debug is on");
