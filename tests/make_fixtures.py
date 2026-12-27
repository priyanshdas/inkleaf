# SPDX-License-Identifier: GPL-3.0-or-later
"""Builds the PDFs the tests use. Run with: python3 tests/make_fixtures.py"""
from pathlib import Path
import subprocess

from reportlab.lib.pagesizes import A4
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas

out = Path(__file__).parent / "fixtures"
out.mkdir(exist_ok=True)

pdfmetrics.registerFont(TTFont("DejaVu", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"))


def sample(path):
    c = canvas.Canvas(str(path), pagesize=A4)
    c.setTitle("Inkleaf sample")
    # page 1: standard font and an embedded TrueType font
    c.setFont("Helvetica", 14)
    c.drawString(72, 760, "Invoice number: INV-2041 for Hotel Aurora")
    c.setFont("DejaVu", 12)
    c.drawString(72, 720, "Guest: Priya Sharma, Room 304, three nights")
    c.drawString(72, 700, "Total due: 18,450 rupees")
    c.setFillColorRGB(0.85, 0.92, 1)
    c.rect(60, 600, 300, 60, fill=1, stroke=0)
    c.setFillColorRGB(0, 0, 0)
    c.setFont("Times-Roman", 16)
    c.drawString(72, 625, "Text on a tinted background")
    c.showPage()
    # page 2: rotated text and a second line
    c.setFont("Helvetica-Bold", 20)
    c.drawString(72, 760, "Page two heading")
    c.saveState()
    c.translate(300, 400)
    c.rotate(30)
    c.setFont("Helvetica", 12)
    c.drawString(0, 0, "Slanted line of text")
    c.restoreState()
    c.showPage()
    # page 3
    c.setFont("Courier", 12)
    c.drawString(72, 760, "Third page in Courier")
    c.showPage()
    c.save()


def form(path):
    c = canvas.Canvas(str(path), pagesize=A4)
    c.setFont("Helvetica", 12)
    c.drawString(72, 780, "Guest registration")
    c.drawString(72, 740, "Name")
    c.acroForm.textfield(name="guest_name", x=160, y=732, width=250, height=20)
    c.drawString(72, 700, "Nights")
    c.acroForm.textfield(name="nights", x=160, y=692, width=60, height=20)
    c.drawString(72, 660, "Breakfast included")
    c.acroForm.checkbox(name="breakfast", x=220, y=656, size=16)
    c.drawString(72, 620, "Room type")
    c.acroForm.choice(name="room_type", x=160, y=612, width=150, height=20,
                      options=["Standard", "Deluxe", "Suite"], value="Standard")
    c.drawString(72, 580, "Payment")
    c.acroForm.radio(name="payment", value="card", x=160, y=576, size=14, selected=True)
    c.drawString(180, 578, "Card")
    c.acroForm.radio(name="payment", value="cash", x=240, y=576, size=14)
    c.drawString(260, 578, "Cash")
    c.showPage()
    c.save()


def photo(path):
    """Two pages sharing one big, high-quality photo, stored twice (the way
    merging a file with itself does). Compress should shrink and merge it."""
    import random
    from PIL import Image, ImageFilter
    random.seed(7)
    w, h = 2800, 1900
    img = Image.new("RGB", (w, h))
    px = img.load()
    for y in range(h):
        for x in range(w):
            px[x, y] = (int(255 * x / w), int(255 * y / h), (x * y) % 256)
    noise = Image.effect_noise((w, h), 40).convert("RGB")
    img = Image.blend(img, noise, 0.25).filter(ImageFilter.GaussianBlur(1))
    tmp = out / "_photo.jpg"
    img.save(tmp, quality=95)
    single = out / "_photo-single.pdf"
    c = canvas.Canvas(str(single), pagesize=A4)
    c.setFont("Helvetica", 18)
    c.drawString(72, 780, "Holiday photo")
    c.drawImage(str(tmp), 72, 300, width=450, height=450 * h / w)
    c.showPage()
    c.save()
    copy = out / "_photo-copy.pdf"
    copy.write_bytes(single.read_bytes())
    subprocess.run(["qpdf", "--empty", "--pages", str(single), str(copy), "--", str(path)], check=True)
    for f in (tmp, single, copy):
        f.unlink()


def scan(path):
    """A 'scanned' page: just a picture of text, no text layer, for OCR."""
    from PIL import Image, ImageDraw, ImageFont
    dpi = 200
    w, h = int(8.27 * dpi), int(11.69 * dpi)
    img = Image.new("L", (w, h), 250)
    d = ImageDraw.Draw(img)
    font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf", 44)
    lines = ["Grand Hotel Aurora", "Booking reference 58213",
             "Guest: Rohan Verma", "Check-in on Monday morning"]
    for i, line in enumerate(lines):
        d.text((180, 240 + i * 110), line, fill=20, font=font)
    tmp = out / "_scan.png"
    img.save(tmp)
    c = canvas.Canvas(str(path), pagesize=A4)
    c.drawImage(str(tmp), 0, 0, width=A4[0], height=A4[1])
    c.showPage()
    c.save()
    tmp.unlink()


def office(folder):
    """Word, Excel, PowerPoint, CSV and Markdown files for the convert-to-PDF tests."""
    import docx, openpyxl, pptx
    from pptx.util import Inches, Pt
    d = docx.Document()
    d.add_heading("Guest welcome letter", 1)
    p = d.add_paragraph("Dear Ms. Kavya Rao, thank you for choosing ")
    p.add_run("Grand Hotel Aurora").bold = True
    p.add_run(". Breakfast is served from 7 am.")
    t = d.add_table(rows=3, cols=2)
    for r, (k, v) in enumerate([("Room", "Rate"), ("Deluxe", "8,500"), ("Suite", "14,000")]):
        t.cell(r, 0).text, t.cell(r, 1).text = k, v
    d.save(folder / "letter.docx")

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "March"
    ws.append(["Date", "Rooms sold", "Revenue"])
    ws.append(["01-03", 42, 351000])
    ws.append(["02-03", 39, 327500])
    ws["A1"].font = openpyxl.styles.Font(bold=True)
    wb.save(folder / "occupancy.xlsx")

    deck = pptx.Presentation()
    s1 = deck.slides.add_slide(deck.slide_layouts[0])
    s1.shapes.title.text = "Quarterly review"
    s1.placeholders[1].text = "Front office team"
    s2 = deck.slides.add_slide(deck.slide_layouts[1])
    s2.shapes.title.text = "Highlights"
    body = s2.placeholders[1].text_frame
    body.text = "Occupancy up to 81 percent"
    body.add_paragraph().text = "Guest score 4.6 out of 5"
    box = s2.shapes.add_textbox(Inches(6), Inches(6), Inches(3), Inches(0.6))
    box.text_frame.text = "Prepared by Meera"
    box.text_frame.paragraphs[0].runs[0].font.size = Pt(14)
    deck.save(folder / "review.pptx")

    (folder / "rates.csv").write_text("Room,Rate,Breakfast\nDeluxe,8500,yes\nSuite,\"14,000\",yes\n")
    (folder / "notes.md").write_text("# Housekeeping notes\n\n- Change towels **daily**\n- Restock the minibar\n")


def table_pdf(path):
    """A simple invoice table, for PDF to Excel."""
    c = canvas.Canvas(str(path), pagesize=A4)
    c.setFont("Helvetica-Bold", 12)
    rows = [("Item", "Qty", "Amount"), ("Room night", "3", "25,500"), ("Breakfast", "3", "1,800"), ("Laundry", "1", "450")]
    for i, (a, b, d) in enumerate(rows):
        y = 760 - i * 22
        c.setFont("Helvetica-Bold" if i == 0 else "Helvetica", 12)
        c.drawString(72, y, a)
        c.drawRightString(300, y, b)
        c.drawRightString(450, y, d)
    c.showPage()
    c.save()


def faded(path):
    """A poor photocopy: yellowed grey paper, washed-out grey text and a little blur, for Enhance."""
    from PIL import Image, ImageDraw, ImageFilter, ImageFont
    import random
    random.seed(7)
    dpi = 150
    w, h = int(8.27 * dpi), int(11.69 * dpi)
    img = Image.new("RGB", (w, h), (196, 188, 168))
    d = ImageDraw.Draw(img)
    font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf", 30)
    lines = ["Faded memo, page one", "Kitchen order for Friday",
             "Twelve kilos of basmati rice", "Saffron, cardamom and ghee"]
    for i, line in enumerate(lines):
        d.text((140, 180 + i * 80), line, fill=(120, 114, 102), font=font)
    # paper grain
    px = img.load()
    for _ in range(w * h // 40):
        x, y = random.randrange(w), random.randrange(h)
        r, g, b = px[x, y]
        n = random.randint(-14, 14)
        px[x, y] = (r + n, g + n, b + n)
    img = img.filter(ImageFilter.GaussianBlur(1.1))
    tmp = out / "_faded.jpg"
    img.save(tmp, quality=85)
    c = canvas.Canvas(str(path), pagesize=A4)
    for _ in range(2):
        c.drawImage(str(tmp), 0, 0, width=A4[0], height=A4[1])
        c.showPage()
    c.save()
    tmp.unlink()


def vertical_cjk(path):
    """Classical Chinese set top to bottom, so Find has to join one letter per run."""
    import shutil, tempfile
    ns = ('xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '
          'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" '
          'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" '
          'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"')
    doc = f"""<?xml version="1.0" encoding="UTF-8"?>
<office:document {ns} office:version="1.2" office:mimetype="application/vnd.oasis.opendocument.text">
<office:automatic-styles>
<style:page-layout style:name="pm1"><style:page-layout-properties fo:page-width="21cm" fo:page-height="29.7cm" style:writing-mode="tb-rl" fo:margin="2cm"/></style:page-layout>
<style:style style:name="P1" style:family="paragraph"><style:text-properties style:font-name-asian="Noto Serif CJK TC" style:font-size-asian="20pt" fo:font-size="20pt"/></style:style>
</office:automatic-styles>
<office:master-styles><style:master-page style:name="Standard" style:page-layout-name="pm1"/></office:master-styles>
<office:body><office:text><text:p text:style-name="P1">上古天真論篇第一</text:p><text:p text:style-name="P1">昔在黃帝，生而神靈，弱而能言。</text:p></office:text></office:body></office:document>
"""
    with tempfile.TemporaryDirectory() as tmp:
        src = Path(tmp) / f"{path.stem}.fodt"
        src.write_text(doc, encoding="utf-8")
        subprocess.run(["soffice", "--headless", "--convert-to", "pdf", "--outdir", tmp, str(src)], check=True, capture_output=True)
        shutil.copy(Path(tmp) / f"{path.stem}.pdf", path)


def linked(path):
    """Three pages; the third is secret, and page one links to it, as do a note and a bookmark."""
    from pypdf import PdfReader, PdfWriter
    from pypdf.generic import ArrayObject, DictionaryObject, FloatObject, NameObject, NumberObject, TextStringObject
    base = path.with_suffix(".base.pdf")
    c = canvas.Canvas(str(base))
    for t in ["Page one is public", "Page two is public", "TOP SECRET SALARY 98765"]:
        c.drawString(72, 720, t)
        c.showPage()
    c.save()
    w = PdfWriter(clone_from=PdfReader(base))
    p1, p3 = w.pages[0], w.pages[2]
    box = lambda *v: ArrayObject([FloatObject(x) for x in v])
    link = DictionaryObject({NameObject("/Type"): NameObject("/Annot"), NameObject("/Subtype"): NameObject("/Link"),
                             NameObject("/Rect"): box(72, 700, 200, 730), NameObject("/Border"): ArrayObject([NumberObject(0)] * 3),
                             NameObject("/Dest"): ArrayObject([p3.indirect_reference, NameObject("/Fit")])})
    # some programs write a note's page as /P; this one names page three
    note = DictionaryObject({NameObject("/Type"): NameObject("/Annot"), NameObject("/Subtype"): NameObject("/Text"),
                             NameObject("/Rect"): box(300, 700, 320, 720), NameObject("/Contents"): TextStringObject("see page 3"),
                             NameObject("/P"): p3.indirect_reference})
    p1[NameObject("/Annots")] = ArrayObject([w._add_object(link), w._add_object(note)])
    w.add_outline_item("Secret", 2)
    w.write(path)
    base.unlink()


def redact_hidden(path):
    """Secrets under one box in every place a page can hold them, plus things
    outside the box that have to survive. The redaction tests box x 60-460,
    y 590-740 on page one."""
    import io
    from PIL import Image
    from pypdf import PdfReader, PdfWriter
    from pypdf.generic import ArrayObject, DecodedStreamObject, DictionaryObject, FloatObject, NameObject, TextStringObject
    from reportlab.lib.utils import ImageReader
    red = Image.new("RGB", (400, 100), (200, 30, 30))
    base = path.with_suffix(".base.pdf")
    c = canvas.Canvas(str(base))
    c.drawString(72, 720, "Name: DIRECTSECRET")
    c.beginForm("box")  # a Form XObject
    c.drawString(72, 680, "Code: XOBJSECRET")
    c.endForm()
    c.doForm("box")
    c.drawImage(ImageReader(red), 72, 600, width=200, height=30)  # a picture under the box...
    c.drawInlineImage(red, 300, 600, width=60, height=20)  # ...an inline one...
    c.drawImage(ImageReader(red), 72, 100, width=200, height=30)  # ...and the same picture away from it
    c.drawString(72, 80, "Footer: PUBLICTEXT")
    c.showPage()
    c.save()

    w = PdfWriter(clone_from=PdfReader(base))
    page = w.pages[0]
    tagged = DecodedStreamObject()
    tagged.set_data(b"BT /F1 12 Tf 72 700 Td /Span <</ActualText (ALTSECRET) /MCID 0>> BDC (Hidden: xx) Tj EMC ET")
    page[NameObject("/Contents")] = ArrayObject([page.raw_get("/Contents"), w._add_object(tagged)])
    box = lambda *v: ArrayObject([FloatObject(x) for x in v])
    add = lambda d: w._add_object(DictionaryObject({NameObject(k): v for k, v in d.items()}))
    annot = lambda kind, rect, **more: add({"/Type": NameObject("/Annot"), "/Subtype": NameObject(kind), "/Rect": box(*rect), **more})
    words = lambda s: TextStringObject(s)
    free = annot("/FreeText", (72, 640, 300, 660), **{"/Contents": words("Note: ANNOTSECRET"), "/DA": words("/Helv 10 Tf 0 g")})
    sticky = annot("/Text", (320, 700, 340, 720), **{"/Contents": words("Sticky: STICKYSECRET")})
    popup = annot("/Popup", (400, 500, 550, 600), **{"/Parent": sticky})
    sticky.get_object()[NameObject("/Popup")] = popup
    reply = annot("/Text", (500, 100, 520, 120), **{"/IRT": sticky, "/Contents": words("Reply: REPLYSECRET")})
    kept = annot("/Text", (500, 50, 520, 70), **{"/Contents": words("Kept: KEPTNOTE")})
    field = annot("/Widget", (320, 660, 450, 680), **{"/FT": NameObject("/Tx"), "/T": words("ssn"),
                                                    "/V": words("FIELDSECRET"), "/DA": words("/Helv 10 Tf 0 g")})
    field.get_object()[NameObject("/P")] = page.indirect_reference
    page[NameObject("/Annots")] = ArrayObject([free, sticky, popup, reply, kept, field])
    w._root_object[NameObject("/AcroForm")] = DictionaryObject({NameObject("/Fields"): ArrayObject([field])})
    w.write(path)
    base.unlink()


def redact_unmeasured(path):
    """Text under the box in a font InkLeaf can't measure (vertical writing),
    so it can't be taken out and the redaction has to refuse."""
    from pypdf import PdfReader, PdfWriter
    from pypdf.generic import ArrayObject, DecodedStreamObject, DictionaryObject, NameObject, NumberObject, TextStringObject
    base = path.with_suffix(".base.pdf")
    c = canvas.Canvas(str(base))
    c.drawString(72, 720, "Name: SECRET")
    c.showPage()
    c.save()
    w = PdfWriter(clone_from=PdfReader(base))
    page = w.pages[0]
    cid = DictionaryObject({NameObject("/Type"): NameObject("/Font"), NameObject("/Subtype"): NameObject("/CIDFontType2"),
                            NameObject("/BaseFont"): NameObject("/Upright"),
                            NameObject("/CIDSystemInfo"): DictionaryObject({NameObject("/Registry"): TextStringObject("Adobe"),
                                                                           NameObject("/Ordering"): TextStringObject("Identity"),
                                                                           NameObject("/Supplement"): NumberObject(0)})})
    font = DictionaryObject({NameObject("/Type"): NameObject("/Font"), NameObject("/Subtype"): NameObject("/Type0"),
                             NameObject("/BaseFont"): NameObject("/Upright"), NameObject("/Encoding"): NameObject("/Identity-V"),
                             NameObject("/DescendantFonts"): ArrayObject([w._add_object(cid)])})
    page["/Resources"]["/Font"][NameObject("/FV")] = w._add_object(font)
    text = DecodedStreamObject()
    text.set_data(b"BT /FV 12 Tf 400 720 Td <00410042> Tj ET")
    page[NameObject("/Contents")] = ArrayObject([page.raw_get("/Contents"), w._add_object(text)])
    w.write(path)
    base.unlink()


# The address the hostile script in xfa-scripts.pdf tries to reach; the
# smoke test listens there and fails if anything arrives.
LEAK_PORT = 47391


def xfa_scripts(path):
    """A small XFA form made to test form scripts: rows whose amounts and
    total calculate themselves (FormCalc), an "Add row" button, a box that
    shows a field, a check with its own message, a message box, barcodes (a
    PDF417 the form fills in and shows, a QR code that follows the total), a
    signature field, notes only for the screen or only for paper (one made
    screen-only by a script), and a field whose script tries every way out of the
    sandbox it can think of."""
    from pypdf import PdfWriter
    from pypdf.generic import ArrayObject, BooleanObject, DecodedStreamObject, DictionaryObject, NameObject

    def field(name, w, ui="<textEdit/>", value="", extra="", attrs=""):
        return (f'<field name="{name}" w="{w}" h="0.35in"{attrs}><ui>{ui}</ui>'
                f'<font typeface="Helvetica" size="10pt"/><margin topInset="0.05in" bottomInset="0.05in"/>'
                f'<caption reserve="0.9in"><value><text>{name}</text></value></caption>'
                f'{value}{extra}</field>')

    js = 'contentType="application/x-javascript"'
    leak = (
        "var p = [typeof fetch, typeof XMLHttpRequest, typeof importScripts, typeof require, typeof process,"
        " typeof WebSocket, typeof postMessage, typeof self, typeof window, typeof document];"
        f' xfa.host.gotoURL("http://127.0.0.1:{LEAK_PORT}/goto");'
        f' app.launchURL("http://127.0.0.1:{LEAK_PORT}/launch");'
        ' this.rawValue = p.join(",");'
    )
    template = f"""<template xmlns="http://www.xfa.org/schema/xfa-template/3.3/">
<subform name="order" layout="tb" locale="en_US">
<pageSet><pageArea name="Page1"><contentArea x="0.5in" y="0.5in" w="7.5in" h="10in"/>
<medium stock="letter" short="8.5in" long="11in"/></pageArea></pageSet>
<subform name="items" layout="tb" w="7.5in">
<subform name="Row" layout="lr-tb" w="7.5in"><occur min="1" max="5"/>
{field("Qty", "2in", "<numericEdit/>", "<value><integer/></value>")}
{field("Price", "2in", "<numericEdit/>", "<value><decimal/></value>")}
{field("Amount", "3in", "<numericEdit/>", "<value><decimal/></value>", "<calculate><script>Qty * Price</script></calculate>", ' access="readOnly"')}
</subform>
</subform>
{field("AddRow", "2in", "<button/>", "", f'<event activity="click"><script {js}>items._Row.addInstance(1);</script></event>')}
{field("Total", "3in", "<numericEdit/>", "<value><decimal/></value>", "<calculate><script>Sum(items.Row[*].Amount)</script></calculate>", ' access="readOnly"')}
{field("Discount", "2in", "<checkButton/>", "<items><integer>1</integer><integer>0</integer></items>", f'<event activity="click"><script {js}>Code.presence = this.rawValue == 1 ? "visible" : "hidden";</script></event>')}
{field("Code", "3in", "<textEdit/>", "", f'<validate scriptTest="error"><message><text name="scriptTest">The code must be 6 capital letters.</text></message><script {js}>this.rawValue == null || /^[A-Z]{{6}}$/.test(this.rawValue)</script></validate>', ' presence="hidden"')}
{field("Check", "2in", "<button/>", "", f'<event activity="click"><script {js}>xfa.host.messageBox(Total.rawValue > 100 ? "Big order" : "Small order", "Order check", 2, 3);</script></event>')}
{field("Name", "4in")}
{field("Encode", "2in", "<button/>", "", f'<event activity="click"><script {js}>Barcodes.Paper.rawValue = "INKLEAF|" + Name.rawValue + "|" + Total.rawValue + "|"; Barcodes.presence = "visible"; DraftNote.relevant = "-print";</script></event>')}
<subform name="Barcodes" w="7.5in" layout="tb" presence="hidden">
<field name="Paper" w="3.75in" h="2in" access="readOnly"><ui><barcode type="pdf417" moduleWidth="0.338mm" moduleHeight="0.676mm" errorCorrectionLevel="5"/></ui>
<bind match="none"/><caption placement="bottom" reserve="0.25in"><font typeface="Helvetica" size="6pt"/><para hAlign="center"/><value><text>ORDER-1</text></value></caption></field>
</subform>
<field name="Qr" w="1.5in" h="1.5in" access="readOnly"><ui><barcode type="QRCode" moduleWidth="1mm" errorCorrectionLevel="1"/></ui>
<bind match="none"/><calculate><script {js}>"TOTAL " + Total.rawValue</script></calculate></field>
<draw name="ScreenNote" w="4in" h="0.3in" relevant="-print"><value><text>SCREEN ONLY NOTE</text></value></draw>
<draw name="PaperNote" w="4in" h="0.3in" relevant="+print"><value><text>PRINTED COPY ONLY</text></value></draw>
<draw name="DraftNote" w="4in" h="0.3in"><value><text>DRAFT UNTIL ENCODED</text></value></draw>
<field name="Sign" w="3in" h="0.6in"><ui><signature/></ui><caption reserve="0.9in"><value><text>Signature</text></value></caption></field>
{field("Leak", "7in", "<textEdit/>", "", f'<event activity="initialize"><script {js}>{leak}</script></event>')}
{field("LeakFc", "7in", "<textEdit/>", "", f'<event activity="initialize"><script>$.rawValue = Get("http://127.0.0.1:{LEAK_PORT}/get")</script></event>')}
</subform>
</template>"""
    datasets = ('<xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/"><xfa:data><order>'
                '<items><Row><Qty>2</Qty><Price>10</Price></Row></items>'
                '</order></xfa:data></xfa:datasets>')
    config = ('<config xmlns="http://www.xfa.org/schema/xci/3.1/"><present><pdf><version>1.7</version></pdf>'
              '<xdp><packets>*</packets></xdp></present></config>')
    xdp = f'<xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/">{config}{template}{datasets}</xdp:xdp>'

    w = PdfWriter()
    w.add_blank_page(width=612, height=792)
    stream = DecodedStreamObject()
    stream.set_data(xdp.encode("utf-8"))
    acro = DictionaryObject({NameObject("/Fields"): ArrayObject(), NameObject("/XFA"): w._add_object(stream)})
    w._root_object[NameObject("/AcroForm")] = w._add_object(acro)
    w._root_object[NameObject("/NeedsRendering")] = BooleanObject(True)
    w.write(path)



def tiff_logo():
    """A small TIFF picture, base64: a green bar on white."""
    import base64, io
    from PIL import Image, ImageDraw
    img = Image.new("RGB", (60, 24), "white")
    ImageDraw.Draw(img).rectangle([4, 8, 56, 16], fill=(43, 115, 86))
    buf = io.BytesIO()
    img.save(buf, format="TIFF")
    return base64.b64encode(buf.getvalue()).decode("ascii")


def xfa_flow(path):
    """A small flowed XFA form for parts that move: a box that grows with its
    text, with a field under it; a tick box that hides a whole section, with a
    field after it that should move up into the space; and one that only makes
    a section invisible, which keeps its space, as XFA says. Also a list that
    fills another from its change event (a country's states); a money field
    with a display picture, and one with quoted text and a null{} choice; a
    TIFF picture (as Adobe Designer forms often carry); and an "email this
    form" button (<submit target="mailto:…">)."""
    from pypdf import PdfWriter
    from pypdf.generic import ArrayObject, BooleanObject, DecodedStreamObject, DictionaryObject, NameObject

    js = 'contentType="application/x-javascript"'

    def field(name, w="4in", h=' h="0.35in"', ui="<textEdit/>", extra=""):
        return (f'<field name="{name}" w="{w}"{h}><ui>{ui}</ui>'
                f'<font typeface="Helvetica" size="10pt"/><margin topInset="0.05in" bottomInset="0.05in"/>'
                f'<caption reserve="1.2in"><value><text>{name}</text></value></caption>{extra}</field>')

    def toggle(name, target, off):
        return field(name, "3in", ui="<checkButton/>",
                     extra=f'<items><integer>1</integer><integer>0</integer></items>'
                           f'<event activity="click"><script {js}>{target}.presence = this.rawValue == 1 ? "{off}" : "visible";</script></event>')

    section = lambda name: (f'<subform name="{name}" w="7.5in" layout="tb">'
                            f'<draw name="{name}Text" w="7in" h="1in"><value><text>THE {name.upper()} SECTION, ONE INCH TALL</text></value>'
                            f'<font typeface="Helvetica" size="12pt"/></draw></subform>')
    template = f"""<template xmlns="http://www.xfa.org/schema/xfa-template/3.3/">
<subform name="flow" layout="tb" locale="en_US">
<pageSet><pageArea name="Page1"><contentArea x="0.5in" y="0.5in" w="7.5in" h="10in"/>
<medium stock="letter" short="8.5in" long="11in"/></pageArea></pageSet>
{field("Story", "6in", ' minH="0.4in"', '<textEdit multiLine="1"/>')}
{field("AfterStory")}
{toggle("HideExtra", "Extra", "hidden")}
{section("Extra")}
{field("AfterExtra")}
{toggle("BlankSpare", "Spare", "invisible")}
{section("Spare")}
{field("AfterSpare")}
<field name="Country" w="4in" h="0.35in"><ui><choiceList/></ui><font typeface="Helvetica" size="10pt"/>
<caption reserve="1.2in"><value><text>Country</text></value></caption>
<items><text>Canada</text><text>India</text></items>
<event activity="change"><script {js}>State.clearItems();
var list = xfa.event.newText == "India" ? ["Jharkhand", "Odisha"] : ["Ontario", "Quebec"];
for (var i = 0; i &lt; list.length; i++) State.addItem(list[i]);
State.rawValue = list[0];</script></event></field>
<field name="State" w="4in" h="0.35in"><ui><choiceList/></ui><font typeface="Helvetica" size="10pt"/>
<caption reserve="1.2in"><value><text>State</text></value></caption></field>
<field name="Price" w="4in" h="0.35in"><ui><numericEdit/></ui><font typeface="Helvetica" size="10pt"/>
<para hAlign="right"/><caption reserve="1.2in"><value><text>Price</text></value></caption>
<format><picture>$z,zz9.99</picture></format><value><decimal>1234.5</decimal></value></field>
<field name="Rate" w="4in" h="0.35in" access="readOnly"><ui><numericEdit/></ui><font typeface="Helvetica" size="10pt"/>
<caption reserve="1.2in"><value><text>Rate</text></value></caption>
<format><picture>null{{'Tax @ 0.00%'}}|'Tax @ 'z9.99'%'</picture></format><value><decimal>7.5</decimal></value></field>
<draw name="Logo" w="1in" h="0.5in"><value><image contentType="image/tif" transferEncoding="base64" aspect="actual">{tiff_logo()}</image></value></draw>
<field name="EmailIt" w="2in" h="0.35in"><ui><button/></ui><font typeface="Helvetica" size="10pt"/>
<caption><value><text>Email this form</text></value></caption>
<event activity="click"><submit format="pdf" target="mailto:orders@example.com"/></event></field>
</subform>
</template>"""
    datasets = ('<xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/"><xfa:data><flow/>'
                '</xfa:data></xfa:datasets>')
    config = ('<config xmlns="http://www.xfa.org/schema/xci/3.1/"><present><pdf><version>1.7</version></pdf>'
              '<xdp><packets>*</packets></xdp></present></config>')
    xdp = f'<xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/">{config}{template}{datasets}</xdp:xdp>'

    w = PdfWriter()
    w.add_blank_page(width=612, height=792)
    stream = DecodedStreamObject()
    stream.set_data(xdp.encode("utf-8"))
    # pdf.js measures growing text with the form's own fonts, so it needs one
    helv = w._add_object(DictionaryObject({NameObject("/Type"): NameObject("/Font"), NameObject("/Subtype"): NameObject("/Type1"),
                                           NameObject("/BaseFont"): NameObject("/Helvetica"), NameObject("/Encoding"): NameObject("/WinAnsiEncoding")}))
    resources = DictionaryObject({NameObject("/Font"): DictionaryObject({NameObject("/Helvetica"): helv})})
    acro = DictionaryObject({NameObject("/Fields"): ArrayObject(), NameObject("/XFA"): w._add_object(stream), NameObject("/DR"): resources})
    w._root_object[NameObject("/AcroForm")] = w._add_object(acro)
    w._root_object[NameObject("/NeedsRendering")] = BooleanObject(True)
    w.write(path)

def objects(path):
    """One page holding each kind of native object the Edit object tool picks:
    a line of text, an embedded picture, a filled rectangle and a shading fill."""
    import io
    from PIL import Image
    from reportlab.lib import colors
    from reportlab.lib.utils import ImageReader

    img = Image.new("RGB", (160, 120))
    px = img.load()
    for y in range(120):
        for x in range(160):
            px[x, y] = ((x * 3) % 220, 90 + (y * 2) % 120, 180 - (x + y) % 140)
    buf = io.BytesIO()
    img.save(buf, "PNG")
    buf.seek(0)

    c = canvas.Canvas(str(path), pagesize=A4)
    c.setFont("Helvetica", 16)
    c.drawString(72, 780, "Native objects to pick")
    c.setFillColorRGB(0.20, 0.45, 0.75)
    c.rect(72, 640, 200, 90, fill=1, stroke=0)
    c.drawImage(ImageReader(buf), 310, 640, width=180, height=120)
    c.setFillColorRGB(0, 0, 0)
    c.saveState()
    clip = c.beginPath()
    clip.rect(72, 420, 300, 140)
    c.clipPath(clip, stroke=0, fill=0)
    c.linearGradient(72, 420, 372, 560, (colors.HexColor("#e8f0ff"), colors.HexColor("#9abcff")))
    c.restoreState()
    c.showPage()
    c.save()


BODY = [
    "This paragraph is ordinary body text, set in the body face at the body",
    "size, so that it is what every other line is measured against. It runs on",
    "for a few lines, which is what makes the size of the body text the size",
    "that carries most of the words on the page.",
]


def paragraph(c, x, y, lines, size=10.5, leading=13.5):
    c.setFont("Helvetica", size)
    for line in lines:
        c.drawString(x, y, line)
        y -= leading
    return y


# --- bookmarks built from headings ------------------------------------------------


def headings(path):
    c = canvas.Canvas(str(path), pagesize=A4)
    c.setTitle("Annual Report on Something")

    def chrome(n):
        # a running head and a page number: both repeat on every page, and
        # neither is a heading
        c.setFont("Helvetica-Bold", 11.5)
        c.drawString(72, 800, "Annual Report on Something")
        c.setFont("Helvetica", 9)
        c.drawRightString(523, 40, str(n))

    chrome(1)
    c.setFont("Helvetica-Bold", 20)
    c.drawString(72, 735, "Annual Report on Something")
    c.setFont("Helvetica", 10.5)
    c.drawString(72, 712, "Prepared by the Office of Reports, 2026")
    # a heading told apart only by its weight, at the body's own size
    c.setFont("Helvetica-Bold", 10.5)
    c.drawString(72, 682, "Abstract")
    y = paragraph(c, 72, 664, BODY)
    c.setFont("Helvetica-Bold", 15)
    c.drawString(72, y - 12, "1 Introduction")
    y = paragraph(c, 72, y - 34, BODY)
    c.setFont("Helvetica-Bold", 15)
    c.drawString(72, y - 12, "2 Background")
    paragraph(c, 72, y - 34, BODY[:3])
    c.showPage()

    chrome(2)
    # two columns, each with its own heading: without a gutter split the two
    # headings would be read as one line
    c.setFont("Helvetica-Bold", 12)
    c.drawString(72, 760, "2.1 Earlier work")
    paragraph(c, 72, 742, ["The left column carries its own", "heading and its own words, and", "the right column carries a", "different one."])
    c.setFont("Helvetica-Bold", 12)
    c.drawString(310, 760, "2.2 Later work")
    paragraph(c, 310, 742, ["The right column is set apart", "from the left by a gutter, and", "its heading belongs to it", "alone."])
    c.showPage()

    chrome(3)
    c.setFont("Helvetica-Bold", 15)
    c.drawString(72, 780, "3 Method")
    c.setFont("Helvetica-Bold", 12)
    c.drawString(72, 748, "3.1 The first part")
    y = paragraph(c, 72, 730, BODY)
    # a row of figures: numbers, but not a numbered heading
    c.setFont("Helvetica", 10.5)
    c.drawString(72, y - 16, "12 768 12 3.99 84.4 77.9 79.8 88.4")
    c.setFont("Helvetica-Bold", 15)
    c.drawString(72, y - 46, "4 Results")
    y = paragraph(c, 72, y - 68, BODY)
    c.setFont("Helvetica-Bold", 15)
    c.drawString(72, y - 12, "5 Conclusion")
    paragraph(c, 72, y - 34, BODY[:2])
    c.save()


def flat_text(path):
    c = canvas.Canvas(str(path), pagesize=A4)
    c.setTitle("A letter with no headings")
    c.setFont("Helvetica", 11)
    y = 780
    for i in range(30):
        c.drawString(72, y, f"Line {i + 1} of an ordinary letter, with no heading anywhere in it at all.")
        y -= 15
    c.save()


headings(out / "headings.pdf")
flat_text(out / "flat-text.pdf")


def saved_edits(path):
    """For issue #68: a line with a link, a field, a comment and a highlight
    over it, set in a font that holds only that line's letters, and a picture
    written into the page itself beside one the page draws twice."""
    import io

    import pikepdf
    from fontTools import subset
    from PIL import Image
    from reportlab.lib.utils import ImageReader

    line = "Total due from the hotel"
    c = canvas.Canvas(str(path), pagesize=(595, 842))
    c.linkURL("https://example.com", (72, 755, 300, 775))
    c.acroForm.textfield(name="f", x=200, y=757, width=60, height=14)
    c.textAnnotation("Check this", (150, 757, 168, 775))
    c.highlightAnnotation("hl", (100, 757, 140, 772))
    red = Image.new("RGB", (20, 20), (200, 40, 40))
    c.drawInlineImage(red, 100, 400, 80, 80)
    c.drawImage(ImageReader(red), 300, 400, 80, 80)
    c.drawImage(ImageReader(red), 300, 400, 80, 80)
    c.showPage()
    c.save()

    options = subset.Options(retain_gids=True, name_IDs=["*"], layout_features=[])
    font = subset.load_font("/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf", options)
    cut = subset.Subsetter(options)
    cut.populate(text=line)
    cut.subset(font)
    program = io.BytesIO()
    font.save(program)
    cmap, widths = font.getBestCmap(), font["hmtx"].metrics
    glyph = {ch: font.getGlyphID(cmap[ord(ch)]) for ch in line}
    em = 1000 / font["head"].unitsPerEm

    with pikepdf.open(path, allow_overwriting_input=True) as pdf:
        name = pikepdf.Name("/ABCDEF+DejaVuSerif")
        letters = "\n".join(f"<{g:04X}> <{ord(ch):04X}>" for ch, g in glyph.items())
        to_unicode = (
            "/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /X def /CMapType 2 def\n"
            "1 begincodespacerange <0000> <FFFF> endcodespacerange\n"
            f"{len(glyph)} beginbfchar\n{letters}\nendbfchar endcmap end end"
        )
        descriptor = pdf.make_indirect(pikepdf.Dictionary(
            Type=pikepdf.Name.FontDescriptor, FontName=name, Flags=6, FontBBox=[-770, -347, 2105, 1109],
            ItalicAngle=0, Ascent=939, Descent=-236, CapHeight=729, StemV=80, FontFile2=pdf.make_stream(program.getvalue())))
        w = pikepdf.Array()
        for ch, g in glyph.items():
            w.append(g)
            w.append(pikepdf.Array([round(widths[cmap[ord(ch)]][0] * em)]))
        cid = pdf.make_indirect(pikepdf.Dictionary(
            Type=pikepdf.Name.Font, Subtype=pikepdf.Name.CIDFontType2, BaseFont=name, CIDToGIDMap=pikepdf.Name.Identity,
            CIDSystemInfo=pikepdf.Dictionary(Registry="Adobe", Ordering="Identity", Supplement=0), FontDescriptor=descriptor, W=w))
        page = pdf.pages[0]
        page.Resources.Font.FS = pikepdf.Dictionary(
            Type=pikepdf.Name.Font, Subtype=pikepdf.Name.Type0, BaseFont=name, Encoding=pikepdf.Name("/Identity-H"),
            DescendantFonts=[cid], ToUnicode=pdf.make_stream(to_unicode.encode()))
        codes = "".join(f"{glyph[ch]:04X}" for ch in line)
        page.contents_add(pdf.make_stream(f"BT /FS 14 Tf 72 760 Td <{codes}> Tj ET".encode()), prepend=True)
        pdf.save(path)


sample(out / "sample.pdf")
objects(out / "objects.pdf")
office(out)
table_pdf(out / "table.pdf")
photo(out / "photo.pdf")
scan(out / "scan.pdf")
faded(out / "faded.pdf")
form(out / "form.pdf")
vertical_cjk(out / "vertical.pdf")
linked(out / "linked.pdf")
redact_hidden(out / "redact-hidden.pdf")
redact_unmeasured(out / "redact-unmeasured.pdf")
xfa_scripts(out / "xfa-scripts.pdf")
xfa_flow(out / "xfa-flow.pdf")
subprocess.run(["qpdf", "--encrypt", "", "owner-secret", "256", "--modify=none", "--",
                str(out / "sample.pdf"), str(out / "owner-locked.pdf")], check=True)
subprocess.run(["qpdf", "--encrypt", "open-sesame", "owner-secret", "256", "--",
                str(out / "sample.pdf"), str(out / "password.pdf")], check=True)
headings(out / "headings.pdf")
flat_text(out / "flat-text.pdf")
saved_edits(out / "saved-edits.pdf")
print("fixtures written to", out)
