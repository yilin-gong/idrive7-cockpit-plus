#!/usr/bin/env python3
"""Rewrite apps/id7_cockpit_plus/cjk_gothic.pack from zlib (CGOT1) to stored (CGOTR): same 12-byte header layout,
magic CGOTR, the TTF as is. bmw_font.js reads either; stored skips a ~40 ms (desktop) main-thread inflate."""
import sys, zlib
p = sys.argv[1] if len(sys.argv) > 1 else 'apps/id7_cockpit_plus/cjk_gothic.pack'
raw = open(p, 'rb').read()
if raw[:5] == b'CGOTR':
    sys.exit('already stored')
assert raw[:5] == b'CGOT1'
ttf = zlib.decompress(raw[12:])
assert int.from_bytes(raw[8:12], 'big') == len(ttf)
open(p, 'wb').write(b'CGOTR' + raw[5:12] + ttf)
print('%s: %d -> %d bytes' % (p, len(raw), 12 + len(ttf)))
