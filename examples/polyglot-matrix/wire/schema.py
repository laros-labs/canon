"""Validate the exact emitted document, including references, with a separate implementation."""
import json
import sys
from jsonschema import Draft202012Validator

with open(sys.argv[1], encoding="utf-8") as file:
    schema = json.load(file)
Draft202012Validator.check_schema(schema)
for case in json.load(sys.stdin):
    root = {**schema, "$ref": "#/$defs/" + case["type"]}
    errors = list(Draft202012Validator(root).iter_errors(case["wire"]))
    if (not errors) != case["valid"]:
        raise ValueError(f"{case['name']}: {errors[0].message if errors else 'accepted invalid input'}")
