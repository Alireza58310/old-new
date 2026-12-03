#!/data/data/com.termux/files/usr/bin/bash
# اسکریپت تست دانلود صفحه با روش‌های مختلف (ترموکس)
# اجرا: bash termux-test.sh
set -u
URL="https://sub.codmaxx.ir:2096/info/99805dfb7bbab2c7"
OUT="sub_test_results"
mkdir -p "$OUT"
cd "$OUT"

pkg list-installed 2>/dev/null | grep -q '^curl' || pkg install -y curl

echo "=============================================="
echo "۱) ساده، بدون هیچ هدر خاصی"
echo "=============================================="
curl -s -o 01_plain.html -w "HTTP:%{http_code} size:%{size_download} time:%{time_total}s\n" "$URL"

echo "=============================================="
echo "۲) با User-Agent مرورگر (کروم ویندوز)"
echo "=============================================="
curl -s -A "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36" \
  -o 02_chrome.html -w "HTTP:%{http_code} size:%{size_download} time:%{time_total}s\n" "$URL"

echo "=============================================="
echo "۳) با User-Agent خودِ v2rayNG"
echo "=============================================="
curl -s -A "v2rayNG/1.9.0" -o 03_v2rayng.html -w "HTTP:%{http_code} size:%{size_download} time:%{time_total}s\n" "$URL"

echo "=============================================="
echo "۴) با هدرهای کامل‌تر شبیه مرورگر واقعی (Accept, Accept-Language, Referer)"
echo "=============================================="
curl -s \
  -A "Mozilla/5.0 (Linux; Android 13; SM-G991B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36" \
  -H "Accept: text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8" \
  -H "Accept-Language: fa-IR,fa;q=0.9,en-US;q=0.8,en;q=0.7" \
  -H "Referer: https://sub.codmaxx.ir/" \
  -o 04_full_headers.html -w "HTTP:%{http_code} size:%{size_download} time:%{time_total}s\n" "$URL"

echo "=============================================="
echo "۵) HTTP/1.1 به‌جای HTTP/2 (بعضی WAFها رو HTTP2 حساس‌ترن)"
echo "=============================================="
curl -s --http1.1 -A "Mozilla/5.0" -o 05_http11.html -w "HTTP:%{http_code} size:%{size_download} time:%{time_total}s\n" "$URL"

echo "=============================================="
echo "۶) زور با ری‌دایرکت و ignore cert (اگه گواهی مشکل داشت)"
echo "=============================================="
curl -s -L -k -A "Mozilla/5.0" -o 06_force_redirect_k.html -w "HTTP:%{http_code} size:%{size_download} time:%{time_total}s\n" "$URL"

echo "=============================================="
echo "۷) تست چندتا درخواست پشت‌سرهم با فاصله (آیا بعد چندتا بلاک می‌شه؟)"
echo "=============================================="
for i in 1 2 3 4 5; do
  code=$(curl -s -o /dev/null -w "%{http_code}" -A "Mozilla/5.0" "$URL")
  echo "درخواست $i -> HTTP $code"
  sleep 2
done

echo "=============================================="
echo "۸) هدرهای کامل پاسخ (برای دیدن cf-ray / server / هر نشونه‌ای از WAF)"
echo "=============================================="
curl -s -D 08_headers.txt -o /dev/null -A "Mozilla/5.0" "$URL"
cat 08_headers.txt

echo ""
echo "=============================================="
echo "نتیجه: حجم فایل‌ها رو مقایسه کن"
echo "=============================================="
ls -la *.html 2>/dev/null

echo ""
echo "اگه حجم‌ها فرق داشتن یا بعضی‌ها خالی بودن، با دستور زیر محتواشونو ببین:"
echo "  cat $OUT/01_plain.html | head -c 2000"
echo ""
echo "همه‌ی فایل‌ها تو پوشه‌ی: $PWD"
