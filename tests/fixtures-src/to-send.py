"""Builds the file "Prepare to send" is tested on: every thing that should be
taken out of a copy, with a marker string inside it, and the things that must
survive it.

    python3 tests/fixtures-src/to-send.py <out.pdf>

Each removable item carries a marker of its own, so the test can decompress the
result and prove the marker is gone, rather than trusting the app's report.
"""
import io
import json
import sys
import zlib

from pypdf import PdfWriter
from pypdf.generic import (
    ArrayObject, ByteStringObject, DecodedStreamObject, DictionaryObject,
    FloatObject, NameObject, NumberObject, TextStringObject,
)

out = sys.argv[1]

w = PdfWriter()
w.pdf_header = b"%PDF-1.7"


def stream(data, extra=None):
    obj = DecodedStreamObject()
    obj.set_data(data if isinstance(data, bytes) else data.encode("latin-1"))
    for key, value in (extra or {}).items():
        obj[NameObject(key)] = value
    return w._add_object(obj)


def text_ops(font, size, x, y, text, mode=None):
    ops = "BT /%s %s Tf %s %s Td" % (font, size, x, y)
    if mode is not None:
        ops += " %s Tr" % mode
    return ops + " (%s) Tj ET\n" % text


def page_with(ops, properties=None, resources_extra=None):
    page = w.add_blank_page(width=595, height=842)
    resources = DictionaryObject({
        NameObject("/Font"): DictionaryObject({
            NameObject("/F1"): DictionaryObject({
                NameObject("/Type"): NameObject("/Font"),
                NameObject("/Subtype"): NameObject("/Type1"),
                NameObject("/BaseFont"): NameObject("/Helvetica"),
            }),
        }),
    })
    if properties:
        resources[NameObject("/Properties")] = properties
    for key, value in (resources_extra or {}).items():
        resources[NameObject(key)] = value
    page[NameObject("/Resources")] = resources
    contents = stream(ops)
    page[NameObject("/Contents")] = contents
    return page, contents


# --- page one: the marks, the field, the hidden things ---------------------------

ocg = w._add_object(DictionaryObject({
    NameObject("/Type"): NameObject("/OCG"),
    NameObject("/Name"): TextStringObject("LAYER-NAME-MARKER internal workings"),
}))

ops = text_ops("F1", 14, 72, 760, "Consulting agreement - draft")
ops += text_ops("F1", 11, 72, 735, "Rate: 450 EGP per hour")
# the text layer a scan carries: invisible, and must survive
ops += text_ops("F1", 11, 72, 700, "INVISIBLE-OCR-MARKER", mode=3)
page1, page1_contents = page_with(ops, properties=DictionaryObject({NameObject("/ocg1"): ocg}))

# a layer that is switched off, with content of its own
layer_ops = "/OC /ocg1 BDC\n" + text_ops("F1", 11, 72, 660, "LAYER-SECRET-MARKER") + "EMC\n"
page1[NameObject("/Contents")] = ArrayObject([page1_contents, stream(layer_ops)])


def appearance(rect, body, bbox=None):
    box = bbox or [0, 0, rect[2] - rect[0], rect[3] - rect[1]]
    return stream(body, {
        "/Type": NameObject("/XObject"),
        "/Subtype": NameObject("/Form"),
        "/FormType": NumberObject(1),
        "/BBox": ArrayObject([FloatObject(v) for v in box]),
        "/Resources": DictionaryObject({}),
    })


def annot(subtype, rect, ap=None, **extra):
    d = DictionaryObject()
    d[NameObject("/Type")] = NameObject("/Annot")
    d[NameObject("/Subtype")] = NameObject("/" + subtype)
    d[NameObject("/Rect")] = ArrayObject([FloatObject(v) for v in rect])
    if ap is not None:
        d[NameObject("/AP")] = DictionaryObject({NameObject("/N"): ap})
    for key, value in extra.items():
        d[NameObject("/" + key)] = value
    return w._add_object(d)


highlight_ap = appearance((72, 728, 260, 742), "1 1 0 rg 0 0 188 14 re f")
highlight = annot(
    "Highlight", (72, 728, 260, 742), ap=highlight_ap,
    QuadPoints=ArrayObject([FloatObject(v) for v in (72, 742, 260, 742, 72, 728, 260, 728)]),
    C=ArrayObject([FloatObject(1), FloatObject(1), FloatObject(0)]),
    T=TextStringObject("MARK-AUTHOR-MARKER"),
)
ink_ap = appearance((72, 600, 200, 640), "0 0 1 RG 2 w 2 2 m 120 34 l S")
ink = annot("Ink", (72, 600, 200, 640), ap=ink_ap, T=TextStringObject("MARK-AUTHOR-MARKER"),
            InkList=ArrayObject([ArrayObject([FloatObject(v) for v in (72, 600, 120, 620, 200, 640)])]))
note = annot(
    "Text", (300, 700, 320, 720),
    Contents=TextStringObject("NOTE-SECRET-MARKER internal note, do not send"),
    T=TextStringObject("MARK-AUTHOR-MARKER"),
    Name=NameObject("/Comment"),
)
link = annot(
    "Link", (72, 730, 260, 745),
    A=DictionaryObject({
        NameObject("/S"): NameObject("/URI"),
        NameObject("/URI"): TextStringObject("https://example.com/KEPT-URI-MARKER"),
    }),
)
hidden_note = annot(
    "Text", (400, 700, 420, 720),
    Contents=TextStringObject("HIDDEN-NOTE-MARKER never shown to anyone"),
    F=NumberObject(2),
)
script_link = annot(
    "Link", (72, 560, 260, 580),
    A=DictionaryObject({
        NameObject("/S"): NameObject("/JavaScript"),
        NameObject("/JS"): TextStringObject("app.alert('JS-ANNOT-MARKER')"),
    }),
)

# a form field with its own appearance and an answer in it
field_ap = stream("BT /Helv 10 Tf 4 6 Td (Ali Hassan) Tj ET", {
    "/Type": NameObject("/XObject"), "/Subtype": NameObject("/Form"), "/FormType": NumberObject(1),
    "/BBox": ArrayObject([FloatObject(0), FloatObject(0), FloatObject(260), FloatObject(22)]),
    "/Resources": DictionaryObject({NameObject("/Font"): DictionaryObject({
        NameObject("/Helv"): DictionaryObject({NameObject("/Type"): NameObject("/Font"),
                                             NameObject("/Subtype"): NameObject("/Type1"),
                                             NameObject("/BaseFont"): NameObject("/Helvetica")}),
    })}),
})
widget = DictionaryObject({
    NameObject("/Type"): NameObject("/Annot"),
    NameObject("/Subtype"): NameObject("/Widget"),
    NameObject("/FT"): NameObject("/Tx"),
    NameObject("/T"): TextStringObject("guest_name"),
    NameObject("/V"): TextStringObject("Ali Hassan"),
    NameObject("/DA"): TextStringObject("/Helv 10 Tf 0 g"),
    NameObject("/Rect"): ArrayObject([FloatObject(v) for v in (160, 660, 420, 682)]),
    NameObject("/AP"): DictionaryObject({NameObject("/N"): field_ap}),
    NameObject("/F"): NumberObject(4),
})
widget_ref = w._add_object(widget)

sig_widget = DictionaryObject({
    NameObject("/Type"): NameObject("/Annot"),
    NameObject("/Subtype"): NameObject("/Widget"),
    NameObject("/FT"): NameObject("/Sig"),
    NameObject("/T"): TextStringObject("approval"),
    NameObject("/Rect"): ArrayObject([FloatObject(v) for v in (160, 620, 420, 650)]),
    NameObject("/F"): NumberObject(4),
    NameObject("/V"): DictionaryObject({
        NameObject("/Type"): NameObject("/Sig"),
        NameObject("/Filter"): NameObject("/Adobe.PPKLite"),
        NameObject("/SubFilter"): NameObject("/adbe.pkcs7.detached"),
        NameObject("/Contents"): ByteStringObject(b"SIGNATURE-MARKER" + b"\x00" * 64),
        NameObject("/ByteRange"): ArrayObject([NumberObject(0), NumberObject(0), NumberObject(0), NumberObject(0)]),
    }),
})
sig_ref = w._add_object(sig_widget)

page1[NameObject("/Annots")] = ArrayObject([
    highlight, ink, note, link, hidden_note, script_link, widget_ref, sig_ref,
])

w._root_object[NameObject("/AcroForm")] = DictionaryObject({
    NameObject("/Fields"): ArrayObject([widget_ref, sig_ref]),
    NameObject("/DA"): TextStringObject("/Helv 0 Tf 0 g"),
    NameObject("/DR"): DictionaryObject({NameObject("/Font"): DictionaryObject({
        NameObject("/Helv"): DictionaryObject({NameObject("/Type"): NameObject("/Font"),
                                             NameObject("/Subtype"): NameObject("/Type1"),
                                             NameObject("/BaseFont"): NameObject("/Helvetica")}),
    })}),
})

# a picture of the page as it once was
thumb = stream(b"\xff", {
    "/Type": NameObject("/XObject"),
    "/Subtype": NameObject("/Image"),
    "/Width": NumberObject(1),
    "/Height": NumberObject(1),
    "/ColorSpace": NameObject("/DeviceGray"),
    "/BitsPerComponent": NumberObject(8),
})
page1[NameObject("/Thumb")] = thumb
page1[NameObject("/LastModified")] = TextStringObject("D:20260101000000Z")

# this app's own description of the marks it drew: the text of a text box is in it
marks = {"v": 1, "marks": [{"id": "m1", "type": "text", "x": 90, "y": 500, "angle": 0,
                            "text": "TEXTBOX-MARKER the sender's private wording",
                            "size": 11, "font": "sans", "bold": False, "italic": False, "color": "#000000"}]}
private = stream(zlib.compress(json.dumps(marks).encode("utf-8")), {"/Filter": NameObject("/FlateDecode")})
page1[NameObject("/PieceInfo")] = DictionaryObject({
    NameObject("/InkLeaf"): DictionaryObject({
        NameObject("/LastModified"): TextStringObject("D:20260101000000Z"),
        NameObject("/Private"): private,
        NameObject("/Images"): DictionaryObject({}),
    }),
})

# --- page two: a picture with camera details in it ---------------------------------

try:
    from PIL import Image
    buf = io.BytesIO()
    Image.new("RGB", (32, 32), (120, 140, 160)).save(buf, format="JPEG", quality=80)
    jpeg = buf.getvalue()
except Exception:  # no PIL: a hand-made 1x1 JPEG
    jpeg = bytes.fromhex(
        "ffd8ffe000104a46494600010100000100010000ffdb004300" + "08" * 64 +
        "ffc0000b080001000101011100ffc40014000100000000000000000000000000000009ffda0008010100003f00d2cf20ffd9"
    )
payload = b"Exif\x00\x00" + b"EXIF-GPS-MARKER camera and location"
app1 = b"\xff\xe1" + (len(payload) + 2).to_bytes(2, "big") + payload
jpeg_with_exif = jpeg[:2] + app1 + jpeg[2:]
photo = stream(jpeg_with_exif, {
    "/Type": NameObject("/XObject"),
    "/Subtype": NameObject("/Image"),
    "/Width": NumberObject(32),
    "/Height": NumberObject(32),
    "/ColorSpace": NameObject("/DeviceRGB"),
    "/BitsPerComponent": NumberObject(8),
    "/Filter": NameObject("/DCTDecode"),
})
page2, _ = page_with(text_ops("F1", 12, 72, 760, "Page two is public") + "q 32 0 0 32 72 680 cm /Im0 Do Q\n",
                  resources_extra={"/XObject": DictionaryObject({NameObject("/Im0"): photo})})

# --- page three --------------------------------------------------------------------

page3, _ = page_with(text_ops("F1", 12, 72, 760, "Page three is public"))
w.add_outline_item("KEPT-BOOKMARK-MARKER chapter one", 0)

# --- what the file says about itself ------------------------------------------------

w.add_metadata({
    "/Title": "KEPT-TITLE-MARKER",
    "/Author": "INFO-AUTHOR-MARKER",
    "/Creator": "INFO-CREATOR-MARKER",
    "/Producer": "INFO-PRODUCER-MARKER",
    "/Subject": "INFO-SUBJECT-MARKER",
    "/Keywords": "INFO-KEYWORDS-MARKER",
})
catalog = w._root_object

catalog[NameObject("/OpenAction")] = w._add_object(DictionaryObject({
    NameObject("/S"): NameObject("/JavaScript"),
    NameObject("/JS"): TextStringObject("app.alert('JS-MARKER document script')"),
}))
catalog[NameObject("/Names")] = DictionaryObject({
    NameObject("/JavaScript"): w._add_object(DictionaryObject({
        NameObject("/Names"): ArrayObject([
            TextStringObject("init"),
            w._add_object(DictionaryObject({
                NameObject("/S"): NameObject("/JavaScript"),
                NameObject("/JS"): TextStringObject("this.print(); // JS-NAMED-MARKER"),
            })),
        ]),
    })),
})

attachment_data = b"ATTACH-MARKER the sender's private workings"
attachment = stream(attachment_data, {"/Type": NameObject("/EmbeddedFile"), "/Subtype": NameObject("/text#2Fplain")})
filespec = w._add_object(DictionaryObject({
    NameObject("/Type"): NameObject("/Filespec"),
    NameObject("/F"): TextStringObject("salary-workings.txt"),
    NameObject("/UF"): TextStringObject("salary-workings.txt"),
    NameObject("/EF"): DictionaryObject({NameObject("/F"): attachment}),
}))
catalog[NameObject("/Names")][NameObject("/EmbeddedFiles")] = w._add_object(DictionaryObject({
    NameObject("/Names"): ArrayObject([TextStringObject("salary-workings.txt"), filespec]),
}))
catalog[NameObject("/Collection")] = DictionaryObject({
    NameObject("/Type"): NameObject("/Collection"),
    NameObject("/View"): NameObject("/D"),
})

catalog[NameObject("/OCProperties")] = DictionaryObject({
    NameObject("/OCGs"): ArrayObject([ocg]),
    NameObject("/D"): DictionaryObject({
        NameObject("/OFF"): ArrayObject([ocg]),
        NameObject("/Order"): ArrayObject([ocg]),
    }),
})

xmp = b"""<?xpacket begin="\xef\xbb\xbf" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:pdf="http://ns.adobe.com/pdf/1.3/">
<dc:creator><rdf:Seq><rdf:li>XMP-AUTHOR-MARKER</rdf:li></rdf:Seq></dc:creator>
<xmp:CreatorTool>XMP-TOOL-MARKER</xmp:CreatorTool>
<pdf:Producer>XMP-PRODUCER-MARKER</pdf:Producer>
</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>"""
catalog[NameObject("/Metadata")] = stream(xmp, {"/Type": NameObject("/Metadata"), "/Subtype": NameObject("/XML")})

w._ID = ArrayObject([ByteStringObject(b"ORIGINAL-ID-MARKER"), ByteStringObject(b"ORIGINAL-ID-2-MARK")])

with open(out, "wb") as f:
    w.write(f)
print("wrote", out)
