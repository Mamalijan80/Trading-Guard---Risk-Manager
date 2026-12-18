#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Haelt die vier Stellen zusammen, an denen eine Versionsnummer steht.

WARUM DIESES WERKZEUG EXISTIERT
-------------------------------
`docs/PROP-FIRM-READINESS.md` fuehrt "Versionsnachvollziehbarkeit" seit v0.35 als
offenen Punkt, und der Punkt wurde groesser statt kleiner. Gemessen am 18.12.2026:

    EA_VER (MamalTrading.mq4)   0.73
    SRV_VER (server.js)         gab es NICHT - nur Kommentare bis v0.74
    package.json                0.71.0   -> drei Nummern hinterher
    STATUS.md ("Stand")         EA v0.61 / Cockpit v0.62   -> zwoelf hinterher

Die Fusszeile des Dashboards zeigte darum "EA v0.73" und ueber das Cockpit selbst
gar nichts. Damit war die eine Frage, die eine Prop-Firma im Streitfall stellt -
WELCHER STAND LIEF AN TAG X AUF DEM KONTO? - fuer die Haelfte des Werkzeugs nicht
beantwortbar, und das Reifedokument behauptete einen Stand, den es nicht mehr gab.

Das ist kein Schoenheitsfehler. Eine Versionsnummer, die dreizehn Ausgaben
hinterherlaeuft, ist schlimmer als gar keine: sie sieht aus wie eine Auskunft.

Nach jedem Hochzaehlen laufen lassen:

    python3 vercheck.py

Rueckgabewert 0 = alle vier Stellen stimmen ueberein, 1 = mindestens eine weicht ab.
"""
import io
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)


def read(rel):
    with io.open(os.path.join(ROOT, rel), encoding='utf-8') as fh:
        return fh.read()


def find(rel, pattern, label):
    """Sucht genau einen Treffer. Kein Treffer und mehrere Treffer sind beide ein
    Fehler - bei mehreren waere nicht entscheidbar, welcher der gueltige ist."""
    try:
        hits = re.findall(pattern, read(rel))
    except IOError as exc:
        return None, '%s: Datei nicht lesbar (%s)' % (label, exc)
    if len(hits) != 1:
        return None, '%s: %d Treffer in %s (genau 1 erwartet)' % (label, len(hits), rel)
    return hits[0], None


def main():
    found = {}
    problems = []

    checks = [
        ('EA_VER',        'ea/mt4/MamalTrading.mq4', r'#define\s+EA_VER\s+"([0-9.]+)"'),
        ('SRV_VER',       'cockpit/server.js',       r"const\s+SRV_VER\s*=\s*'([0-9.]+)'"),
        ('package.json',  'cockpit/package.json',    r'"version"\s*:\s*"([0-9.]+)"'),
        ('STATUS.md EA',  'docs/STATUS.md',          r'## Current overall status \(EA v([0-9.]+)'),
        ('STATUS.md Srv', 'docs/STATUS.md',          r'## Current overall status \(EA v[0-9.]+ \u00b7 cockpit v([0-9.]+)\)'),
    ]
    for label, rel, pattern in checks:
        val, err = find(rel, pattern, label)
        if err:
            problems.append(err)
        else:
            found[label] = val

    print('Gefundene Versionsangaben')
    for label, _, _ in checks:
        print('  %-14s %s' % (label, found.get(label, '- nicht gefunden -')))
    print('')

    # package.json traegt Patch-Stellen (0.75.0), die anderen nicht (0.75).
    pkg = found.get('package.json')
    pkg_mm = '.'.join(pkg.split('.')[:2]) if pkg else None

    srv = found.get('SRV_VER')
    if srv and pkg_mm and srv != pkg_mm:
        problems.append('SRV_VER (%s) und package.json (%s) laufen auseinander.' % (srv, pkg))
    if pkg and len(pkg.split('.')) != 3:
        problems.append('package.json braucht drei Stellen (npm-Konvention), hat "%s".' % pkg)

    if srv and found.get('STATUS.md Srv') and srv != found['STATUS.md Srv']:
        problems.append('STATUS.md nennt Cockpit v%s, der Code ist v%s.'
                        % (found['STATUS.md Srv'], srv))
    ea = found.get('EA_VER')
    if ea and found.get('STATUS.md EA') and ea != found['STATUS.md EA']:
        problems.append('STATUS.md nennt EA v%s, EA_VER ist %s.'
                        % (found['STATUS.md EA'], ea))

    if problems:
        print('FEHLER: %d Abweichung(en).' % len(problems))
        for p in problems:
            print('  - ' + p)
        print('')
        print('Eine Versionsnummer, die hinterherlaeuft, ist schlimmer als keine:')
        print('sie sieht aus wie eine Auskunft. Vor dem Forward-Test geradeziehen.')
        return 1

    print('Alle vier Stellen nennen denselben Stand (EA %s, Cockpit %s).' % (ea, srv))
    return 0


if __name__ == '__main__':
    sys.exit(main())
