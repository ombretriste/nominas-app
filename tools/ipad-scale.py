#!/usr/bin/env python3
"""Genera, al final de styles.css, el bloque que agranda las letras en iPad (≥700 px) manteniendo las
proporciones: copia cada regla que fija el tamaño de letra (font-size, font, line-height en px) dentro de
@media (min-width: 700px), con los px multiplicados por SCALE. Las reglas que ya eran solo para iPad
(dentro de un @media min-width) se copian sin cambiar, para que el orden de la cascada se mantenga.
Volver a ejecutarlo tras cambiar tamaños de letra:  python3 tools/ipad-scale.py"""
import re, pathlib

SCALE = 1.2
CSS = pathlib.Path(__file__).resolve().parent.parent / 'styles.css'
START = '/* >>> iPad: letras más grandes (generado por tools/ipad-scale.py; no editar a mano) */'
END = '/* <<< iPad: letras más grandes */'

src = CSS.read_text()
if START in src:
    src = src[:src.index(START)].rstrip() + '\n'

def strip_comments(s):
    return re.sub(r'/\*.*?\*/', '', s, flags=re.S)

def scale_px(v):
    return re.sub(r'(-?\d*\.?\d+)px', lambda m: f'{round(float(m.group(1)) * SCALE, 2):g}px', v)

out = []  # (media, selector, decls)
def walk(text, media):
    i = 0
    while i < len(text):
        j = text.find('{', i)
        if j < 0:
            break
        head = text[i:j].strip()
        # bloque hasta su llave de cierre
        depth, k = 1, j + 1
        while depth and k < len(text):
            depth += {'{': 1, '}': -1}.get(text[k], 0)
            k += 1
        body = text[j + 1:k - 1]
        i = k
        if head.startswith('@media'):
            walk(body, media + [head[6:].strip()])
        elif head.startswith('@'):
            continue  # @keyframes, @supports…
        else:
            decls = []
            for d in body.split(';'):
                if ':' not in d:
                    continue
                prop, val = (x.strip() for x in d.split(':', 1))
                if prop in ('font-size', 'font') or (prop == 'line-height' and 'px' in val):
                    decls.append((prop, val))
            if decls:
                out.append((media, ' '.join(head.split()), decls))

walk(strip_comments(src), [])

lines = [START, f'@media (min-width: 700px) {{ body {{ font-size: {16 * SCALE:g}px; }} }}']
for media, sel, decls in out:
    if any('max-width' in m or 'prefers-' in m for m in media):
        continue  # no se aplica en iPad
    ipad_only = any('min-width' in m for m in media)
    body = ' '.join(f'{p}: {v if ipad_only else scale_px(v)};' for p, v in decls)
    cond = ' and '.join(media) if ipad_only else '(min-width: 700px)'
    lines.append(f'@media {cond} {{ {sel} {{ {body} }} }}')
lines.append(END)
CSS.write_text(src + '\n' + '\n'.join(lines) + '\n')
print(len(lines) - 3, 'reglas')
