
import pytesseract
from PIL import Image
import re

pytesseract.pytesseract.tesseract_cmd = (
    r"C:\Program Files\Tesseract-OCR\tesseract.exe"
)

image = Image.open("receipt3.jpg")
text = pytesseract.image_to_string(image)

# pattern = r''
pattern = r'(\d+ ETB)|(\d+\.\d\d)|(\b\d{1,3}(?:,\d{3})*(?:\.\d+)?(?!\d)\.\d\d)'
matches = re.findall(pattern, text, re.IGNORECASE)
print("\nFound Amounts:")
big_amount = 0
for values in matches: 
   for match in values: 
       if match == '': match = '0'
       formatted_match = float(match.replace('ETB', '').replace(",", "").strip())

       if formatted_match > big_amount: big_amount = formatted_match

print(big_amount)