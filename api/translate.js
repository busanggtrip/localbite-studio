// Vercel Node.js Serverless Function
// 매장 정보(상호명·카테고리·위치·영업시간·특징·메뉴)를 실제 번역 엔진으로 번역해 반환합니다.
//
//   POST /api/translate
//   { "lang": "en" | "ja" | "zh",
//     "store": { name, category, location, hours, feature, menus: [{ name, price, desc }] } }
//
//   → { ok: true, data: { name, category, location, hours, feature, menus: [{ name, price, desc }] } }
//
// 번역 구조
//   1) 한식·일식·횟집·국밥·분식·카페·주류·편의시설 전용 다국어 용어집(Glossary, 280+ 항목)을
//      먼저 적용합니다. 메뉴명·카테고리·편의시설이 용어집과 정확히 일치하면 엔진 호출 없이 즉시 반환하고,
//      문장/복합 메뉴명에 포함된 핵심 음식명은 마커([[G1]])로 보호해 엔진이 이상하게 번역하는 것을 막습니다.
//   2) 상호명은 한자 직역 대신 상호 고유명을 로마자(영어/중국어)·가타카나(일본어)로 음차하고,
//      업종·지점·지역명만 자연스럽게 번역하며 원문(한글)을 괄호로 병기합니다(지도 검색·택시용).
//   3) 번역 엔진은 환경변수에 따라 자동 선택됩니다.
//        DEEPL_API_KEY  → DeepL 우선
//        OPENAI_API_KEY → OpenAI 우선
//        (없거나 실패하면) 무료 Google 공개 번역 엔드포인트
//      여러 문자열은 [[LB0]] 마커로 묶어 보내고, 마커가 깨지면 개별 호출로 자동 재시도합니다.

const SUPPORTED_LANGS = new Set(["en", "ja", "zh"]);

const TARGET_LANG = {
  en: "en",
  ja: "ja",
  zh: "zh-TW", // 번체 중국어
};

// 마커가 깨졌거나 응답이 막혔을 때 순서대로 시도하는 엔드포인트
const ENGINE_HOSTS = [
  "https://translate.googleapis.com",
  "https://clients5.google.com",
  "https://translate.google.com",
];

const MAX_ITEMS_PER_REQUEST = 8;
const MAX_CHARS_PER_REQUEST = 900;
const INLINE_MAX_CHARS_PER_REQUEST = 380;
const FETCH_TIMEOUT_MS = 8000;
const PAID_FETCH_TIMEOUT_MS = 20000;

const CACHE_TTL_MS = 1000 * 60 * 60; // 1시간
const CACHE_MAX_ENTRIES = 800;
const textCache = new Map(); // `${tl}\u0000${text}` → { value, exp }

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const MARKER_RE = /\[\[\s*LB\s*(\d+)\s*\]\]/g;
const GLOSSARY_MARKER_RE = /\[\[\s*G\s*(\d+)\s*\]\]/g;

class TranslateError extends Error {
  constructor(message, code = "translate_failed") {
    super(message);
    this.name = "TranslateError";
    this.code = code;
  }
}

// =====================================================================
// 1) 한식·맛집 전용 다국어 용어집 (Glossary)
//    각 행: [한국어, English, 日本語, 繁體中文]
// =====================================================================

const GLOSSARY_ROWS = [
  // ---- 생선회·해산물 ----
  ["방어회", "Yellowtail Sashimi", "ブリの刺身", "鰤魚生魚片"],
  ["대방어", "Large Yellowtail", "大ブリ", "大鰤魚"],
  ["방어", "Yellowtail", "ブリ", "鰤魚"],
  ["광어회", "Flatfish Sashimi", "ヒラメの刺身", "比目魚生魚片"],
  ["광어", "Flatfish", "ヒラメ", "比目魚"],
  ["우럭회", "Rockfish Sashimi", "クロソイの刺身", "黑石斑魚生魚片"],
  ["우럭", "Rockfish", "クロソイ", "黑石斑魚"],
  ["연어회", "Salmon Sashimi", "サーモン刺身", "鮭魚生魚片"],
  ["연어", "Salmon", "サーモン", "鮭魚"],
  ["모듬회", "Assorted Sashimi", "刺身盛り合わせ", "綜合生魚片"],
  ["모둠회", "Assorted Sashimi", "刺身盛り合わせ", "綜合生魚片"],
  ["물회", "Cold Raw Fish Soup", "ムルフェ（冷たい刺身スープ）", "水冷生魚片湯"],
  ["매운탕", "Spicy Fish Stew", "メウンタン（魚の辛味スープ）", "辣魚湯"],
  ["회덮밥", "Raw Fish Rice Bowl", "フェドッパプ（刺身丼）", "生魚片蓋飯"],
  ["알탕", "Fish Roe Stew", "アルタン（魚の卵スープ）", "魚卵湯"],
  ["동태탕", "Pollack Soup", "スケトウダラのスープ", "凍明太魚湯"],
  ["후식동태탕", "After-Meal Pollack Soup", "〆のスケトウダラスープ", "收尾凍明太魚湯"],
  ["북어국", "Dried Pollack Soup", "干しスケトウダラスープ", "明太魚乾湯"],
  ["생선구이", "Grilled Fish", "焼き魚", "烤魚"],
  ["고등어구이", "Grilled Mackerel", "サバの塩焼き", "烤青花魚"],
  ["갈치구이", "Grilled Cutlassfish", "タチウオの塩焼き", "烤白帶魚"],
  ["조기구이", "Grilled Yellow Croaker", "イシモチの塩焼き", "烤黃花魚"],
  ["박대구이", "Grilled Tongue Sole", "カレイの塩焼き", "烤舌鰈"],
  ["박대", "Tongue Sole", "カレイ", "舌鰈"],
  ["꽁치", "Saury", "サンマ", "秋刀魚"],
  ["과메기", "Semi-Dried Saury (Gwamegi)", "干しサンマ（クァメギ）", "半乾秋刀魚"],
  ["햇과메기", "New-Harvest Gwamegi", "新物の干しサンマ", "當季半乾秋刀魚"],
  ["꽁치과메기", "Saury Gwamegi", "サンマの干し物", "秋刀魚半乾"],
  ["밀치", "Milkfish", "サバヒー", "虱目魚"],
  ["참치", "Tuna", "マグロ", "鮪魚"],
  ["참치회", "Tuna Sashimi", "マグロの刺身", "鮪魚生魚片"],
  ["참다랑어", "Bluefin Tuna", "本マグロ", "黑鮪魚"],
  ["도미", "Sea Bream", "タイ", "鯛魚"],
  ["도미회", "Sea Bream Sashimi", "タイの刺身", "鯛魚生魚片"],
  ["민어", "Croaker", "ニベ", "黃魚"],
  ["민어회", "Croaker Sashimi", "ニベの刺身", "黃魚生魚片"],
  ["농어", "Sea Bass", "スズキ", "鱸魚"],
  ["농어회", "Sea Bass Sashimi", "スズキの刺身", "鱸魚生魚片"],
  ["숭어", "Mullet", "ボラ", "烏魚"],
  ["숭어회", "Mullet Sashimi", "ボラの刺身", "烏魚生魚片"],
  ["쭈꾸미", "Webfoot Octopus", "イイダコ", "短蛸"],
  ["쭈꾸미볶음", "Spicy Stir-Fried Webfoot Octopus", "イイダコ炒め", "辣炒短蛸"],
  ["낙지", "Long-Arm Octopus", "テナガダコ", "長蛸"],
  ["산낙지", "Live Octopus", "活きテナガダコ", "活章魚"],
  ["낙지볶음", "Spicy Stir-Fried Octopus", "テナガダコ炒め", "辣炒章魚"],
  ["문어", "Octopus", "タコ", "章魚"],
  ["문어숙회", "Parboiled Octopus", "タコの湯引き", "汆燙章魚"],
  ["오징어", "Squid", "イカ", "魷魚"],
  ["오징어회", "Squid Sashimi", "イカの刺身", "魷魚生魚片"],
  ["오징어볶음", "Spicy Stir-Fried Squid", "イカ炒め", "辣炒魷魚"],
  ["한치", "Spear Squid", "ケンサキイカ", "劍尖魷魚"],
  ["전복", "Abalone", "アワビ", "鮑魚"],
  ["전복버터구이", "Butter-Grilled Abalone", "アワビのバター焼き", "奶油烤鮑魚"],
  ["전복죽", "Abalone Porridge", "アワビ粥", "鮑魚粥"],
  ["굴", "Oyster", "カキ", "牡蠣"],
  ["굴찜", "Steamed Oysters", "カキ蒸し", "蒸牡蠣"],
  ["제철굴찜", "Seasonal Steamed Oysters", "旬のカキ蒸し", "當季蒸牡蠣"],
  ["석화", "Raw Oysters", "生ガキ", "生牡蠣"],
  ["굴전", "Oyster Pancake", "カキのチヂミ", "牡蠣煎餅"],
  ["새우", "Shrimp", "エビ", "蝦"],
  ["새우튀김", "Fried Shrimp", "エビフライ", "炸蝦"],
  ["새우장", "Soy-Marinated Shrimp", "エビの醤油漬け", "醬油醃蝦"],
  ["딱새우", "Red Banded Shrimp", "アカエビ", "赤蝦"],
  ["꽃게", "Blue Crab", "ワタリガニ", "花蟹"],
  ["꽃게탕", "Blue Crab Soup", "ワタリガニスープ", "花蟹湯"],
  ["꽃게장", "Marinated Crab", "ワタリガニの漬け", "醬蟹"],
  ["간장게장", "Soy-Marinated Crab", "ワタリガニの醤油漬け", "醬油蟹"],
  ["양념게장", "Spicy Marinated Crab", "ワタリガニの辛味漬け", "辣醬蟹"],
  ["게장", "Marinated Crab", "カニの漬け", "醬蟹"],
  ["게장김밥", "Marinated Crab Gimbap", "カニの漬けキンパ", "醬蟹紫菜包飯"],
  ["순살꽃게장김밥", "Boneless Marinated Crab Gimbap", "カニの辛味漬けキンパ（殻なし）", "去殼醬蟹紫菜包飯"],
  ["조개", "Clam", "貝", "蛤蜊"],
  ["조개구이", "Grilled Clams", "貝焼き", "烤蛤蜊"],
  ["조개전골", "Clam Hot Pot", "貝の寄せ鍋", "蛤蜊火鍋"],
  ["산더미조개전골", "Mountain-Style Clam Hot Pot", "山盛り貝寄せ鍋", "山丘蛤蜊火鍋"],
  ["해물파전", "Seafood Scallion Pancake", "海鮮ネギチヂミ", "海鮮蔥煎餅"],
  ["해물찜", "Braised Seafood", "海鮮チム", "燉海鮮"],
  ["해물탕", "Spicy Seafood Stew", "海鮮チゲ", "海鮮湯"],
  ["해물전골", "Seafood Hot Pot", "海鮮寄せ鍋", "海鮮火鍋"],
  ["아구찜", "Braised Monkfish", "アンコウの辛味蒸し", "燉鮟鱇魚"],
  ["해산물", "Seafood", "シーフード", "海鮮"],
  ["해물", "Seafood", "海鮮", "海鮮"],
  ["회", "Sashimi", "刺身", "生魚片"],
  ["활어회", "Fresh Raw Fish Sashimi", "活魚の刺身", "活魚生魚片"],
  ["육회", "Beef Tartare", "ユッケ", "生牛肉"],
  ["육사시미", "Beef Sashimi", "牛刺し", "生牛肉片"],
  ["새우볶음밥", "Shrimp Fried Rice", "エビチャーハン", "蝦仁炒飯"],
  ["레알새우탕", "Shrimp Bomb Soup", "エビ爆弾スープ", "鮮蝦炸彈湯"],
  ["해삼", "Sea Cucumber", "ナマコ", "海參"],
  ["멍게", "Sea Squirt", "ホヤ", "海鞘"],
  ["개불", "Spoon Worm", "ユムシ", "海腸"],
  ["꼬막", "Cockle", "アカガイ", "血蚶"],
  ["꼬막무침", "Seasoned Cockles", "アカガイの和え物", "涼拌血蚶"],
  ["장어", "Eel", "ウナギ", "鰻魚"],
  ["장어구이", "Grilled Eel", "鰻の蒲焼き", "烤鰻魚"],
  ["성게알", "Sea Urchin Roe", "ウニ", "海膽"],
  ["성게미역국", "Sea Urchin Seaweed Soup", "ウニとワカメのスープ", "海膽海帶湯"],
  ["회보쌈", "Sashimi & Bossam Set", "刺身とポッサムのセット", "生魚片與白切肉套餐"],
  ["해물칼국수", "Seafood Noodle Soup", "海鮮カルグクス", "海鮮刀切麵"],
  ["조개칼국수", "Clam Noodle Soup", "貝カルグクス", "蛤蜊刀切麵"],
  ["해물라면", "Seafood Ramen", "海鮮ラーメン", "海鮮拉麵"],
  ["바다라면", "Ocean Ramen", "海のラーメン", "海鮮拉麵"],

  // ---- 국밥·고기·찌개·탕 ----
  ["돼지국밥", "Pork Rice Soup", "テジクッパ（豚肉スープご飯）", "豬肉湯飯"],
  ["순대국밥", "Korean Sausage Rice Soup", "スンデクッパ（スンデ入りスープご飯）", "血腸湯飯"],
  ["수육백반", "Boiled Pork Set Meal", "茹で豚肉定食", "白切豬肉定食"],
  ["수육", "Boiled Pork", "茹で豚肉", "白切豬肉"],
  ["국밥", "Rice Soup", "クッパ（ご飯入りスープ）", "湯飯"],
  ["내장탕", "Pork Offal Soup", "豚ホルモンスープ", "豬內臟湯"],
  ["순대", "Sundae (Korean Sausage)", "スンデ", "血腸"],
  ["막창", "Pork Tripe", "豚ホルモン", "豬大腸"],
  ["막창구이", "Grilled Pork Tripe", "ホルモン焼き", "烤豬大腸"],
  ["삼겹살", "Grilled Pork Belly", "サムギョプサル（豚バラ焼き）", "烤五花肉"],
  ["목살", "Pork Neck", "豚肩ロース", "豬頸肉"],
  ["항정살", "Pork Jowl", "豚トロ", "豬頰肉"],
  ["돼지고기", "Pork", "豚肉", "豬肉"],
  ["돼지고기구이", "Grilled Pork", "豚肉焼き", "烤豬肉"],
  ["제육볶음", "Spicy Stir-Fried Pork", "豚肉の辛味炒め", "辣炒豬肉"],
  ["두루치기", "Spicy Pork Stir-Fry", "豚肉の辛味炒め", "辣炒豬肉"],
  ["보쌈", "Bossam (Boiled Pork Wraps)", "ポッサム（茹で豚肉の包み）", "白切肉包菜"],
  ["족발", "Jokbal (Braised Pig's Trotters)", "チョッパル（豚足の煮込み）", "滷豬腳"],
  ["감자탕", "Pork Back-Bone Stew", "カムジャタン（豚背骨の鍋）", "馬鈴薯豬骨湯"],
  ["뼈해장국", "Pork Bone Hangover Soup", "豚骨スープ", "豬骨醒酒湯"],
  ["갈비탕", "Short Rib Soup", "カルビタン（牛カルビスープ）", "牛排骨湯"],
  ["설렁탕", "Ox Bone Soup", "ソルロンタン（牛骨スープ）", "雪濃湯"],
  ["곰탕", "Beef Bone Soup", "コムタン（牛骨スープ）", "牛肉骨湯"],
  ["삼계탕", "Ginseng Chicken Soup", "サムゲタン（参鶏湯）", "人蔘雞湯"],
  ["추어탕", "Loach Soup", "ドジョウスープ", "泥鰍湯"],
  ["닭볶음탕", "Spicy Braised Chicken", "鶏肉の辛味煮込み", "辣燉雞"],
  ["닭도리탕", "Spicy Braised Chicken", "鶏肉の辛味煮込み", "辣燉雞"],
  ["육개장", "Spicy Beef Soup", "ユッケジャン（牛肉の辛味スープ）", "辣牛肉湯"],
  ["김치찌개", "Kimchi Stew", "キムチチゲ", "泡菜鍋"],
  ["된장찌개", "Soybean Paste Stew", "テンジャンチゲ（味噌チゲ）", "大醬鍋"],
  ["부대찌개", "Army Stew", "プデチゲ", "部隊鍋"],
  ["청국장", "Fermented Soybean Stew", "チョングッチャン", "清麴醬湯"],
  ["참치찌개", "Tuna Stew", "ツナチゲ", "鮪魚鍋"],
  ["순두부찌개", "Soft Tofu Stew", "スンドゥブチゲ", "嫩豆腐鍋"],
  ["갈비", "Short Ribs", "カルビ", "排骨"],
  ["생갈비", "Fresh Short Ribs", "生カルビ", "生排骨"],
  ["양념갈비", "Marinated Short Ribs", "味付けカルビ", "醃漬排骨"],
  ["불고기", "Bulgogi (Marinated Beef)", "プルコギ（味付け牛肉焼き）", "韓式烤牛肉"],
  ["소불고기", "Beef Bulgogi", "牛プルコギ", "牛肉烤肉"],
  ["한우", "Korean Beef", "韓牛", "韓牛"],
  ["소고기", "Beef", "牛肉", "牛肉"],
  ["차돌박이", "Beef Brisket", "牛のともバラ", "牛胸肉"],
  ["소고기구이", "Grilled Beef", "牛肉焼き", "烤牛肉"],
  ["육류,고기요리", "Meat & Grilled Meat", "肉料理・焼肉", "肉類・烤肉"],
  ["곱창", "Beef Tripe", "牛ホルモン", "牛腸"],
  ["곱창,막창", "Beef & Pork Tripe", "ホルモン焼き", "烤牛腸・豬腸"],

  // ---- 면·분식·밥 ----
  ["밀면", "Milmyeon (Cold Wheat Noodles)", "ミルミョン（小麦粉の冷麺）", "小麥冷麵"],
  ["비빔밀면", "Spicy Milmyeon", "ビビン小麦冷麺", "辣拌小麥冷麵"],
  ["물밀면", "Cold Broth Milmyeon", "水ミルミョン", "水冷小麥麵"],
  ["냉면", "Cold Buckwheat Noodles", "冷麺", "冷麵"],
  ["비빔냉면", "Spicy Cold Noodles", "ビビン冷麺", "辣拌冷麵"],
  ["물냉면", "Cold Noodle Soup", "水冷麺", "水冷麵"],
  ["칼국수", "Noodle Soup (Kalguksu)", "カルグクス（手打ち麺）", "刀切麵"],
  ["비빔국수", "Spicy Mixed Noodles", "ビビン麺", "辣拌麵"],
  ["잔치국수", "Banquet Noodles", "チャンチグクス（温かい素麺）", "宴會麵"],
  ["콩국수", "Cold Soy Milk Noodle Soup", "コングクス（豆乳冷麺）", "豆漿冷麵"],
  ["쫄면", "Chewy Spicy Noodles", "チョルミョン", "辣拌筋麵"],
  ["국수", "Noodles", "麺", "麵"],
  ["라볶이", "Ramen Tteokbokki", "ラボッキ", "拉麵辣炒年糕"],
  ["떡볶이", "Tteokbokki (Spicy Rice Cakes)", "トッポッキ", "辣炒年糕"],
  ["김밥", "Gimbap (Seaweed Rice Roll)", "キンパプ", "紫菜包飯"],
  ["튀김", "Fried Snacks", "揚げ物", "炸物"],
  ["어묵", "Fish Cake", "練り物（オムク）", "魚板"],
  ["어묵탕", "Fish Cake Soup", "魚肉練り物スープ", "魚板湯"],
  ["우동", "Udon", "うどん", "烏龍麵"],
  ["짜장면", "Jajangmyeon (Black Bean Noodles)", "ジャージャー麺", "炸醬麵"],
  ["짬뽕", "Jjamppong (Spicy Seafood Noodles)", "ちゃんぽん", "炒碼麵"],
  ["탕수육", "Sweet and Sour Pork", "酢豚", "糖醋肉"],
  ["만두", "Dumplings", "餃子", "餃子"],
  ["군만두", "Fried Dumplings", "焼き餃子", "煎餃"],
  ["찐만두", "Steamed Dumplings", "蒸し餃子", "蒸餃"],
  ["돈까스", "Pork Cutlet", "とんかつ", "炸豬排"],
  ["계란찜", "Steamed Egg Pot", "ケランチム（韓国風茶碗蒸し）", "韓式蒸蛋"],
  ["계란말이", "Rolled Omelet", "卵焼き", "玉子燒"],
  ["공기밥", "Bowl of Rice", "ご飯", "白飯"],
  ["비빔밥", "Bibimbap (Mixed Rice)", "ビビンバ", "拌飯"],
  ["돌솥비빔밥", "Stone Pot Bibimbap", "石焼きビビンバ", "石鍋拌飯"],
  ["오므라이스", "Omelet Rice", "オムライス", "蛋包飯"],
  ["카레", "Curry", "カレー", "咖哩"],
  ["낙곱새", "Nakgopsae (Octopus, Tripe & Shrimp Stew)", "ナクコプセ（タコ・ホルモン・エビ鍋）", "章魚肥腸蝦鍋"],
  ["떡만둣국", "Rice Cake Dumpling Soup", "トックマンドゥクク", "年糕餃子湯"],
  ["떡국", "Rice Cake Soup", "トックク（餅スープ）", "年糕湯"],
  ["바지락칼국수", "Clam Noodle Soup", "アサリカルグクス", "蛤蜊刀切麵"],
  ["수제비", "Sujebi (Hand-Pulled Dough Soup)", "スジェビ（すいとん）", "麵疙瘩湯"],

  // ---- 카페·디저트 ----
  ["아메리카노", "Americano", "アメリカーノ", "美式咖啡"],
  ["카페라떼", "Cafe Latte", "カフェラテ", "拿鐵咖啡"],
  ["라떼", "Latte", "ラテ", "拿鐵"],
  ["바닐라라떼", "Vanilla Latte", "バニララテ", "香草拿鐵"],
  ["카푸치노", "Cappuccino", "カプチーノ", "卡布奇諾"],
  ["에스프레소", "Espresso", "エスプレッソ", "濃縮咖啡"],
  ["콜드브루", "Cold Brew", "コールドブリュー", "冷萃咖啡"],
  ["말차라떼", "Matcha Latte", "抹茶ラテ", "抹茶拿鐵"],
  ["녹차라떼", "Green Tea Latte", "グリーンティーラテ", "綠茶拿鐵"],
  ["딸기라떼", "Strawberry Latte", "いちごラテ", "草莓拿鐵"],
  ["초코라떼", "Chocolate Latte", "チョコラテ", "巧克力拿鐵"],
  ["밀크티", "Milk Tea", "ミルクティー", "奶茶"],
  ["스무디", "Smoothie", "スムージー", "冰沙"],
  ["주스", "Juice", "ジュース", "果汁"],
  ["생과일주스", "Fresh Fruit Juice", "生フルーツジュース", "鮮果汁"],
  ["에이드", "Fruit Ade (Sparkling Drink)", "エイド（フルーツソーダ）", "水果氣泡飲"],
  ["크로플", "Croffle", "クロッフル", "可朗芙"],
  ["와플", "Waffle", "ワッフル", "鬆餅"],
  ["티라미수", "Tiramisu", "ティラミス", "提拉米蘇"],
  ["케이크", "Cake", "ケーキ", "蛋糕"],
  ["마카롱", "Macaron", "マカロン", "馬卡龍"],
  ["베이글", "Bagel", "ベーグル", "貝果"],
  ["샌드위치", "Sandwich", "サンドイッチ", "三明治"],
  ["크루아상", "Croissant", "クロワッサン", "可頌"],
  ["브런치", "Brunch", "ブランチ", "早午餐"],
  ["카페", "Cafe", "カフェ", "咖啡廳"],
  ["디저트", "Dessert", "デザート", "甜點"],
  ["카페,디저트", "Cafe & Dessert", "カフェ・デザート", "咖啡廳・甜點"],
  ["베이커리", "Bakery", "ベーカリー", "烘焙坊"],
  ["아이스크림", "Ice Cream", "アイスクリーム", "冰淇淋"],
  ["빙수", "Bingsu (Shaved Ice)", "かき氷", "刨冰"],
  ["팥빙수", "Red Bean Shaved Ice", "あずきかき氷", "紅豆刨冰"],
  ["호떡", "Hotteok (Sweet Pancake)", "ホットク", "糖餅"],
  ["씨앗호떡", "Seed Hotteok", "種入りホットク", "瓜子糖餅"],
  ["붕어빵", "Fish-Shaped Pastry", "たい焼き", "鯛魚燒"],

  // ---- 주류·음료 ----
  ["소주", "Soju", "ソジュ（韓国焼酎）", "韓國燒酒"],
  ["맥주", "Beer", "ビール", "啤酒"],
  ["생맥주", "Draft Beer", "生ビール", "生啤酒"],
  ["수제맥주", "Craft Beer", "クラフトビール", "精釀啤酒"],
  ["하이볼", "Highball", "ハイボール", "威士忌蘇打"],
  ["막걸리", "Makgeolli (Rice Wine)", "マッコリ", "馬格利酒"],
  ["동동주", "Dongdongju (Rice Wine)", "トンドンジュ", "冬冬酒"],
  ["청하", "Cheongha (Rice Wine)", "チョンハ", "清河酒"],
  ["복분자", "Black Raspberry Wine", "覆盆子酒", "覆盆子酒"],
  ["매화수", "Plum Wine", "梅酒", "梅花酒"],
  ["와인", "Wine", "ワイン", "葡萄酒"],
  ["사케", "Sake", "日本酒", "清酒"],
  ["칵테일", "Cocktail", "カクテル", "雞尾酒"],
  ["음료", "Beverage", "飲み物", "飲料"],
  ["콜라", "Cola", "コーラ", "可樂"],
  ["사이다", "Cider (Lemon-Lime Soda)", "サイダー", "汽水"],
  ["탄산수", "Sparkling Water", "炭酸水", "氣泡水"],
  ["생수", "Bottled Water", "ミネラルウォーター", "礦泉水"],
  ["번개볼", "Radler Beer", "ラドラー", "檸檬啤酒"],

  // ---- 업종·카테고리 ----
  ["생선회", "Sashimi (Raw Fish)", "刺身", "生魚片"],
  ["일식당", "Japanese Restaurant", "日本料理店", "日本料理店"],
  ["한식", "Korean Cuisine", "韓国料理", "韓式料理"],
  ["횟집", "Raw Fish Restaurant", "刺身屋", "生魚片店"],
  ["분식", "Korean Snack Bar", "粉食（軽食）", "韓國小吃店"],
  ["해물,조개요리", "Seafood & Clam Dishes", "海鮮・貝料理", "海鮮・蛤蜊料理"],
  ["닭요리", "Chicken Dishes", "鶏肉料理", "雞肉料理"],
  ["일본식", "Japanese Style", "日本式", "日式"],
  ["중식당", "Chinese Restaurant", "中華料理店", "中餐廳"],
  ["양식", "Western Cuisine", "洋食", "西餐"],
  ["포차", "Pocha (Street Tent Bar)", "ポチャ（屋台酒場）", "布帳馬車酒館"],
  ["술집", "Bar", "居酒屋", "酒館"],
  ["호프", "Beer Pub", "ビアホール", "啤酒屋"],
  ["주점", "Pub", "酒場", "酒館"],
  ["뷔페", "Buffet", "ビュッフェ", "自助餐"],
  ["퓨전요리", "Fusion Cuisine", "フュージョン料理", "創意料理"],
  ["다이닝", "Dining Restaurant", "ダイニング", "餐廳"],
  ["스시", "Sushi", "スシ", "壽司"],
  ["초밥", "Sushi", "寿司", "壽司"],
  ["오마카세", "Omakase", "おまかせ", "無菜單料理"],
  ["멕시칸", "Mexican Cuisine", "メキシコ料理", "墨西哥料理"],
  ["아시아음식", "Asian Cuisine", "アジア料理", "亞洲料理"],

  // ---- 편의시설 (feature) ----
  ["남/녀 화장실 구분", "Separate Men's & Women's Restrooms", "男女トイレ別", "男女洗手間分開"],
  ["남녀 화장실 구분", "Separate Men's & Women's Restrooms", "男女トイレ別", "男女洗手間分開"],
  ["화장실", "Restroom", "トイレ", "洗手間"],
  ["단체 이용 가능", "Group Seating Available", "団体利用可", "可團體用餐"],
  ["단체석", "Group Seating", "団体席", "團體座位"],
  ["룸", "Private Room", "個室", "包廂"],
  ["포장", "Takeout", "テイクアウト", "外帶"],
  ["포장 가능", "Takeout Available", "テイクアウト可", "可外帶"],
  ["배달", "Delivery", "配達", "外送"],
  ["유아의자", "High Chair", "子供椅子", "兒童椅"],
  ["무선 인터넷", "Wi-Fi", "無線インターネット（Wi-Fi）", "無線網路"],
  ["와이파이", "Wi-Fi", "Wi-Fi", "Wi-Fi"],
  ["대기공간", "Waiting Area", "待合スペース", "等候區"],
  ["예약", "Reservation", "予約", "預約"],
  ["예약 가능", "Reservations Available", "予約可", "可預約"],
  ["주차", "Parking", "駐車場", "停車場"],
  ["주차 가능", "Parking Available", "駐車可", "可停車"],
  ["무료 주차", "Free Parking", "無料駐車場", "免費停車"],
  ["발렛파킹", "Valet Parking", "バレーパーキング", "代客泊車"],
  ["반려동물 동반", "Pet Friendly", "ペット可", "可攜帶寵物"],
  ["애견동반", "Pet Friendly", "ペット可", "可攜帶寵物"],
  ["흡연 가능", "Smoking Allowed", "喫煙可", "可吸菸"],
  ["금연", "Non-Smoking", "禁煙", "禁菸"],
  ["야외테라스", "Outdoor Terrace", "屋外テラス", "戶外露台"],
  ["테라스", "Terrace", "テラス", "露台"],
  ["콜키지", "Corkage", "持ち込み可（コルケージ）", "可帶酒"],
  ["콜키지 가능", "Corkage Available", "持ち込み可", "可自帶酒水"],
  ["장애인 편의시설", "Wheelchair Accessible", "バリアフリー", "無障礙設施"],
  ["엘리베이터", "Elevator", "エレベーター", "電梯"],
  ["외국어 메뉴", "Foreign Language Menu", "外国語メニュー", "外語菜單"],

  // ---- 시간·기타·표기 ----
  ["매일", "Every Day", "毎日", "每日"],
  ["휴무", "Closed", "定休日", "公休"],
  ["익일", "Next Day", "翌日", "次日"],
  ["라스트오더", "Last Order", "ラストオーダー", "最後點餐"],
  ["브레이크", "Break", "休憩", "休息"],
  ["영업시간", "Business Hours", "営業時間", "營業時間"],
  ["오전", "AM", "午前", "上午"],
  ["오후", "PM", "午後", "下午"],
  ["곱배기", "Extra Large", "大盛り", "加大"],
  ["사리", "Extra Noodles", "麺追加", "加麵"],
  ["사리 추가", "Add Noodles", "麺追加", "加麵"],
  ["리필", "Refill", "おかわり", "續加"],
  ["테이크아웃", "Takeout", "テイクアウト", "外帶"],
  ["시그니처", "Signature", "シグネチャー", "招牌"],
  ["추천", "Recommended", "おすすめ", "推薦"],
  ["인기", "Popular", "人気", "人氣"],
  ["신메뉴", "New Menu", "新メニュー", "新菜單"],
  ["계절메뉴", "Seasonal Menu", "季節限定", "季節限定"],
  ["원산지", "Origin", "原産地", "原產地"],
  ["국내산", "Korean", "韓国産", "韓國產"],
  ["일본산", "Japanese", "日本産", "日本產"],
  ["가격 변동", "Market Price", "時価", "時價"],
  ["가격변동", "Market Price", "時価", "時價"],
  ["시가", "Market Price", "時価", "時價"],
  ["반", "Half", "ハーフ", "半份"],

  // ---- 설명 문장 보정용 세부 재료·표기 ----
  ["회.보.쌈", "Sashimi & Bossam Set", "刺身とポッサムのセット", "生魚片與白切肉套餐"],
  ["후식매운탕", "After-Meal Spicy Fish Stew", "〆のメウンタン", "收尾辣魚湯"],
  ["산더미", "Heaping", "山盛り", "特大份"],
  ["곱창김", "Gopchang Seaweed (Gim)", "コプチャンキム（海苔）", "牛腸海苔"],
  ["쪽파", "Chives", "ワケギ", "細香蔥"],
  ["꼬시래기", "Kkosiraegi (Seaweed)", "トサカノリ", "海藻"],
  ["쌈배추", "Wrap Cabbage", "サンチュ（包み野菜）", "包菜"],
  ["다시마", "Kelp", "昆布", "海帶"],
  ["마늘쫑", "Garlic Scapes", "ニンニクの芽", "蒜苔"],
  ["당근", "Carrot", "ニンジン", "胡蘿蔔"],
  ["숙회", "Parboiled", "湯引き", "汆燙"],
  ["면사리", "Noodles", "麺", "麵"],
];

// 표기 변형(별칭) → 기준 용어
const GLOSSARY_ALIASES = {
  "햇-과메기": "햇과메기",
  "모듬회 (중)": null, // 크기 접미사는 전용 파서로 처리
};

// 부분 치환(문장 속 마스킹)에서 제외할 항목
// — 크기/단위, 시간·안내 문구, 편의시설, 업종명은 문장 안에서 굳이 마스킹하면 어색해지므로
//   정확 일치(lookupExact)로만 용어집을 적용합니다.
const SUBSTRING_STOPLIST = new Set([
  "사리", "반", "특", "곱배기",
  "매일", "익일", "라스트오더", "브레이크", "영업시간", "오전", "오후", "휴무",
  "원산지", "국내산", "일본산", "가격 변동", "가격변동", "시가",
  "시그니처", "추천", "인기", "신메뉴", "계절메뉴", "테이크아웃", "리필",
  "포장", "포장 가능", "배달", "예약", "예약 가능", "주차", "주차 가능", "무료 주차",
  "화장실", "남/녀 화장실 구분", "남녀 화장실 구분", "테라스", "야외테라스",
  "사리 추가",
  "콜키지", "콜키지 가능", "금연", "흡연 가능", "엘리베이터", "와이파이", "무선 인터넷",
  "유아의자", "대기공간", "단체석", "장애인 편의시설", "외국어 메뉴", "발렛파킹",
  "반려동물 동반", "애견동반",
  "일식당", "한식", "분식", "포차", "술집", "호프", "주점", "뷔페",
  "퓨전요리", "다이닝", "스시", "초밥", "오마카세", "생선회", "일본식", "중식당",
  "양식", "멕시칸", "아시아음식", "포장마차", "단체 이용 가능",
]);

// 메뉴명 크기 접미사 (예: "모듬회 (중)")
const SIZE_SUFFIX_VALUES = {
  중: { en: "(M)", ja: "(中)", zh: "(中)" },
  대: { en: "(L)", ja: "(大)", zh: "(大)" },
  소: { en: "(S)", ja: "(小)", zh: "(小)" },
  특: { en: "(Special)", ja: "(特)", zh: "(特)" },
  "1인": { en: "(For 1)", ja: "(1人前)", zh: "(1人份)" },
  "2인": { en: "(For 2)", ja: "(2人前)", zh: "(2人份)" },
  "3~4인": { en: "(For 3–4)", ja: "(3〜4人前)", zh: "(3–4人份)" },
  반: { en: "(Half)", ja: "(ハーフ)", zh: "(半份)" },
  곱배기: { en: "(Extra Large)", ja: "(大盛り)", zh: "(加大)" },
  사리: { en: "(Extra Noodles)", ja: "(麺追加)", zh: "(加麵)" },
};

const MENU_PREFIX_VALUES = {
  특: { en: "Special ", ja: "特盛 ", zh: "特級 " },
  특상: { en: "Premium ", ja: "特上 ", zh: "特上 " },
  특급: { en: "Premium ", ja: "特級 ", zh: "特級 " },
};

// 상호명(매장명) 고유어·업종·지점·지역명: [한국어, English, 日本語, 繁體中文]
// 상호 고유 브랜드는 직역하지 않고 로마자/가타카나로 음차하되, 여기 있는 단어만 자연 번역합니다.
const NAME_TERM_ROWS = [
  ["어시장", "Fish Market", "魚市場", "魚市場"],
  ["수산시장", "Fish Market", "水産市場", "水產市場"],
  ["시장", "Market", "市場", "市場"],
  ["횟집", "Sashimi Restaurant", "刺身屋", "生魚片店"],
  ["식당", "Restaurant", "食堂", "餐廳"],
  ["밥집", "Restaurant", "ごはん屋", "餐廳"],
  ["맛집", "Restaurant", "人気店", "美食店"],
  ["포차", "Pocha", "ポチャ", "布帳馬車"],
  ["호프", "Beer Pub", "ビアホール", "啤酒屋"],
  ["카페", "Cafe", "カフェ", "咖啡廳"],
  ["베이커리", "Bakery", "ベーカリー", "烘焙坊"],
  ["분식", "Snack Shop", "粉食屋", "小吃店"],
  ["치킨", "Chicken Restaurant", "チキン店", "炸雞店"],
  ["고기집", "BBQ Restaurant", "焼肉屋", "烤肉店"],
  ["구이", "Grill", "焼き", "烤肉"],
  ["막창", "Pork Tripe", "ホルモン", "烤腸"],
  ["곱창", "Beef Tripe", "ホルモン", "烤腸"],
  ["냉면", "Cold Noodle Restaurant", "冷麺屋", "冷麵店"],
  ["밀면", "Milmyeon Restaurant", "ミルミョン屋", "小麥冷麵店"],
  ["족발", "Jokbal", "チョッパル", "豬腳店"],
  ["보쌈", "Bossam", "ポッサム", "白切肉店"],
  ["참치", "Tuna Restaurant", "マグロ", "鮪魚店"],
  ["초밥", "Sushi", "寿司", "壽司店"],
  ["스시", "Sushi", "スシ", "壽司店"],
  ["라멘", "Ramen", "ラーメン", "拉麵店"],
  ["우동", "Udon", "うどん", "烏龍麵店"],
  ["돈까스", "Pork Cutlet", "とんかつ", "炸豬排店"],
  ["백반", "Home-Style Meal", "定食", "家常定食"],
  ["밥상", "Meal Table", "食卓", "飯桌"],
  ["해장국", "Hangover Soup Restaurant", "ヘジャンクク", "醒酒湯"],
  ["국밥", "Gukbap Restaurant", "クッパ屋", "湯飯店"],
  ["파전", "Pancake", "チヂミ", "煎餅"],
  ["포장마차", "Street Tent Bar", "ポジャンマチャ", "布帳馬車"],
  ["본점", "Main Branch", "本店", "本店"],
  ["지점", "Branch", "支店", "分店"],
  ["호점", "Branch", "号店", "分店"],
  ["점", "Branch", "店", "店"],
  ["센터", "Center", "センター", "中心"],
  ["마트", "Mart", "マート", "超市"],
  ["빵집", "Bakery", "パン屋", "麵包店"],
  ["거리", "Street", "通り", "街"],
  ["24시", "24 Hours", "24時間", "24小時"],
  ["24시간", "24 Hours", "24時間", "24小時"],
  // 지역명
  ["부산", "Busan", "釜山", "釜山"],
  ["해운대", "Haeundae", "ヘウンデ", "海雲臺"],
  ["광안리", "Gwangalli", "クァンアンリ", "廣安里"],
  ["서면", "Seomyeon", "ソミョン", "西面"],
  ["남포", "Nampo", "ナムポ", "南浦"],
  ["전포", "Jeonpo", "チョンポ", "田浦"],
  ["연산", "Yeonsan", "ヨンサン", "蓮山"],
  ["동래", "Dongnae", "トンネ", "東萊"],
  ["사상", "Sasang", "ササン", "沙上"],
  ["수영", "Suyeong", "スヨン", "水營"],
  ["기장", "Gijang", "キジャン", "機張"],
  ["송정", "Songjeong", "ソンジョン", "松亭"],
  ["영도", "Yeongdo", "ヨンド", "影島"],
  ["사직", "Sajik", "サジク", "社稷"],
  ["일광", "Ilgwang", "イルグァン", "日光"],
  ["정관", "Jeonggwan", "チョングァン", "鼎冠"],
  ["첨단", "Cheomdan", "チョムダン", "尖端"],
  ["광주", "Gwangju", "光州", "光州"],
  ["대구", "Daegu", "大邱", "大邱"],
  ["서울", "Seoul", "ソウル", "首爾"],
  ["제주", "Jeju", "済州", "濟州"],
  ["울산", "Ulsan", "蔚山", "蔚山"],
  ["창원", "Changwon", "昌原", "昌原"],
  ["포항", "Pohang", "浦項", "浦項"],
  ["경주", "Gyeongju", "慶州", "慶州"],
  ["여수", "Yeosu", "麗水", "麗水"],
  ["전주", "Jeonju", "全州", "全州"],
  ["강남", "Gangnam", "江南", "江南"],
  ["홍대", "Hongdae", "ホンデ", "弘大"],
  ["이태원", "Itaewon", "イテウォン", "梨泰院"],
  ["명동", "Myeongdong", "明洞", "明洞"],
  ["종로", "Jongno", "鍾路", "鍾路"],
  ["성수", "Seongsu", "ソンス", "聖水"],
  ["강릉", "Gangneung", "江陵", "江陵"],
  ["속초", "Sokcho", "束草", "束草"],
];

const LANG_INDEX = { en: 1, ja: 2, zh: 3 };

function buildGlossaryIndex() {
  const byLang = { en: new Map(), ja: new Map(), zh: new Map() };
  const compactByLang = { en: new Map(), ja: new Map(), zh: new Map() };
  const rowsByLang = { en: [], ja: [], zh: [] };

  for (const lang of ["en", "ja", "zh"]) {
    const idx = LANG_INDEX[lang];
    for (const row of GLOSSARY_ROWS) {
      const ko = String(row[0] || "").trim();
      const value = String(row[idx] || "").trim();
      if (!ko || !value) continue;
      byLang[lang].set(ko, value);
      const compact = ko.replace(/\s+/g, "");
      if (!compactByLang[lang].has(compact)) compactByLang[lang].set(compact, value);
      rowsByLang[lang].push({ ko, value });
    }
    for (const [alias, base] of Object.entries(GLOSSARY_ALIASES)) {
      if (!base) continue;
      const value = byLang[lang].get(base);
      if (value) byLang[lang].set(alias, value);
    }
    // 부분 치환용 목록: 긴 용어 우선, 2글자 이상, 정지 목록 제외 (+ 띄어쓰기 없는 변형 포함)
    const seen = new Set();
    const substr = [];
    for (const { ko, value } of rowsByLang[lang]) {
      const variants = [ko, ko.replace(/\s+/g, "")];
      for (const v of variants) {
        if (v.length < 2 || SUBSTRING_STOPLIST.has(v) || seen.has(v)) continue;
        seen.add(v);
        substr.push({ ko: v, value });
      }
    }
    // 표시용 용어 수 (행 기준)
    rowsByLang[lang] = rowsByLang[lang];
    substr.sort((a, b) => b.ko.length - a.ko.length);
    rowsByLang[lang].substr = substr;
  }
  return { byLang, compactByLang, rowsByLang };
}

const GLOSSARY_INDEX = buildGlossaryIndex();
const GLOSSARY_BY_LANG = GLOSSARY_INDEX.byLang;
const COMPACT_GLOSSARY_BY_LANG = GLOSSARY_INDEX.compactByLang;
const GLOSSARY_SUBSTRING_TERMS = {
  en: GLOSSARY_INDEX.rowsByLang.en.substr,
  ja: GLOSSARY_INDEX.rowsByLang.ja.substr,
  zh: GLOSSARY_INDEX.rowsByLang.zh.substr,
};

const NAME_TERMS_BY_LANG = (() => {
  const out = { en: new Map(), ja: new Map(), zh: new Map() };
  for (const lang of ["en", "ja", "zh"]) {
    const idx = LANG_INDEX[lang];
    for (const row of NAME_TERM_ROWS) {
      const ko = String(row[0] || "").trim();
      const value = String(row[idx] || "").trim();
      if (ko && value) out[lang].set(ko, value);
    }
  }
  return out;
})();

const NAME_SUFFIX_KEYS = [
  ...new Set(NAME_TERM_ROWS.map((r) => String(r[0] || "").trim()).filter(Boolean)),
].sort((a, b) => b.length - a.length);

const GLOSSARY_STATS = {
  en: GLOSSARY_BY_LANG.en.size,
  ja: GLOSSARY_BY_LANG.ja.size,
  zh: GLOSSARY_BY_LANG.zh.size,
};

// =====================================================================
// 2) 한국어 로마자 표기 · 가타카나 음차 (상호명 보존용)
// =====================================================================

const HANGUL_CHO = ["g", "kk", "n", "d", "tt", "r", "m", "b", "pp", "s", "ss", "", "j", "jj", "ch", "k", "t", "p", "h"];
const HANGUL_JUNG = ["a", "ae", "ya", "yae", "eo", "e", "yeo", "ye", "o", "wa", "wae", "oe", "yo", "u", "wo", "we", "wi", "yu", "eu", "ui", "i"];
const HANGUL_JONG = ["", "k", "k", "ks", "n", "nj", "nh", "t", "l", "lk", "lm", "lb", "ls", "lt", "lp", "lh", "m", "p", "ps", "t", "t", "ng", "t", "t", "k", "t", "p", "h"];

function hangulToRoman(text) {
  let out = "";
  for (const ch of String(text)) {
    const code = ch.charCodeAt(0) - 0xac00;
    if (code < 0 || code > 11171) {
      out += ch;
      continue;
    }
    const cho = Math.floor(code / 588);
    const jung = Math.floor((code % 588) / 28);
    const jong = code % 28;
    out += HANGUL_CHO[cho] + HANGUL_JUNG[jung] + HANGUL_JONG[jong];
  }
  return out;
}

function capitalizeAscii(s) {
  const str = String(s ?? "");
  return str ? str.charAt(0).toUpperCase() + str.slice(1) : str;
}

const KANA_CHO_KEYS = ["g", "kk", "n", "d", "tt", "r", "m", "b", "pp", "s", "ss", "", "j", "jj", "ch", "k", "t", "p", "h"];
const KANA_JONG = ["", "ク", "ク", "クス", "ン", "ン", "ン", "ッ", "ル", "ルク", "ルム", "ル", "ル", "ル", "ルプ", "ル", "ム", "プ", "プ", "ッ", "ッ", "ン", "ッ", "ッ", "ク", "ッ", "プ", "ッ"];
const KANA_VOWEL_ONLY = ["ア", "エ", "ヤ", "イェ", "オ", "エ", "ヨ", "イェ", "オ", "ワ", "ウェ", "ウェ", "ヨ", "ウ", "ウォ", "ウェ", "ウィ", "ユ", "ウ", "ウィ", "イ"];

function kanaRow(key, voiced) {
  if (voiced) {
    if (key === "g") return ["ガ", "ギ", "グ", "ゲ", "ゴ"];
    if (key === "d") return ["ダ", "ディ", "ドゥ", "デ", "ド"];
    if (key === "b") return ["バ", "ビ", "ブ", "ベ", "ボ"];
  }
  switch (key) {
    case "g":
    case "k":
    case "kk":
      return ["カ", "キ", "ク", "ケ", "コ"];
    case "n":
      return ["ナ", "ニ", "ヌ", "ネ", "ノ"];
    case "d":
    case "t":
    case "tt":
      return ["タ", "ティ", "トゥ", "テ", "ト"];
    case "r":
      return ["ラ", "リ", "ル", "レ", "ロ"];
    case "m":
      return ["マ", "ミ", "ム", "メ", "モ"];
    case "b":
    case "p":
    case "pp":
      return ["パ", "ピ", "プ", "ペ", "ポ"];
    case "s":
    case "ss":
      return ["サ", "シ", "ス", "セ", "ソ"];
    case "j":
    case "jj":
      return ["ジャ", "ジ", "ジュ", "ジェ", "ジョ"];
    case "ch":
      return ["チャ", "チ", "チュ", "チェ", "チョ"];
    case "h":
      return ["ハ", "ヒ", "フ", "ヘ", "ホ"];
    default:
      return ["ア", "イ", "ウ", "エ", "オ"];
  }
}

function kanaSyllable(choIdx, jungIdx, voiced) {
  const key = KANA_CHO_KEYS[choIdx];
  if (key === "") return KANA_VOWEL_ONLY[jungIdx] || "ア";
  const row = kanaRow(key, voiced);
  switch (jungIdx) {
    case 0: // ㅏ
      return row[0];
    case 1: // ㅐ
      return row[3];
    case 2: // ㅑ
      return row[1] + "ャ";
    case 3: // ㅒ
      return "イェ";
    case 4: // ㅓ
      return row[4];
    case 5: // ㅔ
      return row[3];
    case 6: // ㅕ
      return row[1] + "ョ";
    case 7: // ㅖ
      return row[3];
    case 8: // ㅗ
      return row[4];
    case 9: // ㅘ
      if (key === "h") return "ファ";
      if (key === "g" || key === "k") return voiced ? "グァ" : "クァ";
      return row[0] + "ァ";
    case 10: // ㅙ
      return row[3];
    case 11: // ㅚ
      return row[3];
    case 12: // ㅛ
      return row[1] + "ョ";
    case 13: // ㅜ
      return row[2];
    case 14: // ㅝ
      return row[2] + "ォ";
    case 15: // ㅞ
      return row[3];
    case 16: // ㅟ
      return row[2] + "ィ";
    case 17: // ㅠ
      return row[1] + "ュ";
    case 18: // ㅡ
      if (key === "j" || key === "jj") return "ズ";
      if (key === "ch") return "ツ";
      return row[2];
    case 19: // ㅢ
      return row[2] + "ィ";
    case 20: // ㅣ
      return row[1];
    default:
      return row[0];
  }
}

function hangulToKatakana(text) {
  let out = "";
  let syllableIndex = 0;
  for (const ch of String(text)) {
    const code = ch.charCodeAt(0) - 0xac00;
    if (code < 0 || code > 11171) {
      out += ch;
      syllableIndex = 0;
      continue;
    }
    const choIdx = Math.floor(code / 588);
    const jungIdx = Math.floor((code % 588) / 28);
    const jongIdx = code % 28;
    const key = KANA_CHO_KEYS[choIdx];
    const voiced = syllableIndex > 0 && (key === "g" || key === "d" || key === "b");
    out += kanaSyllable(choIdx, jungIdx, voiced) + (KANA_JONG[jongIdx] || "");
    syllableIndex++;
  }
  return out;
}

// =====================================================================
// 3) 용어집 매칭 · 마스킹 · 복원 · 메뉴명/상호명 보정
// =====================================================================

function normKey(s) {
  return String(s ?? "")
    .replace(/（/g, "(")
    .replace(/）/g, ")")
    .replace(/[\u00a0\t]+/g, " ")
    .replace(/^[\s*·•★]+|[\s*·•★]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function compactKey(s) {
  return String(s ?? "").replace(/\s+/g, "");
}

function lookupExact(lang, key) {
  const map = GLOSSARY_BY_LANG[lang];
  if (!map) return null;
  const normalized = normKey(key);
  if (!normalized) return null;
  if (map.has(normalized)) return map.get(normalized);
  const cMap = COMPACT_GLOSSARY_BY_LANG[lang];
  const compact = compactKey(normalized);
  return cMap && cMap.has(compact) ? cMap.get(compact) : null;
}

// 텍스트 안의 한국어 용어집 항목을 [[G1]] 마커로 보호 → 엔진이 이상하게 번역하지 못하게 함
// extraTerms: 매장 상호명처럼 문맥별로 추가로 보호할 고유명사 [{ ko, value }]
function maskKoreanTerms(text, lang, extraTerms = []) {
  let out = String(text ?? "");
  const slots = [];
  const terms = extraTerms.length
    ? [...extraTerms, ...(GLOSSARY_SUBSTRING_TERMS[lang] || [])].sort((a, b) => b.ko.length - a.ko.length)
    : GLOSSARY_SUBSTRING_TERMS[lang] || [];
  for (const { ko, value } of terms) {
    if (!ko || ko.length < 2 || !out.includes(ko)) continue;
    let from = 0;
    let idx = out.indexOf(ko, from);
    if (idx === -1) continue;
    let result = "";
    while (idx !== -1) {
      result += out.slice(from, idx);
      slots.push(value);
      result += `[[G${slots.length}]]`;
      from = idx + ko.length;
      idx = out.indexOf(ko, from);
    }
    out = result + out.slice(from);
  }
  return { masked: out, slots };
}

function restoreGlossaryMarkers(text, slots) {
  if (!slots || !slots.length) return text;
  return String(text ?? "").replace(GLOSSARY_MARKER_RE, (m, rawIdx) => {
    const value = slots[Number(rawIdx) - 1];
    return value !== undefined ? value : m;
  });
}

const MENU_SIZE_TAIL_RE =
  /\s*(?:[\(\[\{]\s*(3\s*[~\-–〜]\s*4\s*인|[12]\s*인|중|대|소|특|반|곱배기|사리)\s*[\)\]\}]|(?:3\s*[~\-–〜]\s*4\s*인|[12]\s*인|중|대|소|특|반|곱배기|사리))\s*$/;

function normalizeSizeKey(raw) {
  return String(raw || "").replace(/\s+/g, "").replace(/[–〜]/g, "~").replace(/-/g, "~");
}

function parseMenuName(src, lang) {
  let text = normKey(src);
  const parsed = { sizeKey: null, prefix: null, core: text };

  const m = text.match(MENU_SIZE_TAIL_RE);
  if (m) {
    const key = normalizeSizeKey(m[1]);
    const core = text.slice(0, m.index).trim();
    if (core && SIZE_SUFFIX_VALUES[key]) {
      parsed.sizeKey = key;
      text = core;
    }
  }

  let prefixMatch = text.match(/^(특상|특급|특)(?:\s+|[-:·]\s*)(.+)$/);
  if (prefixMatch && !/^제/.test(prefixMatch[2])) {
    parsed.prefix = prefixMatch[1];
    text = prefixMatch[2].trim();
  } else {
    const bareMatch = text.match(/^(특)([가-힣].+)$/);
    if (bareMatch && lookupExact(lang, bareMatch[2])) {
      parsed.prefix = bareMatch[1];
      text = bareMatch[2].trim();
    }
  }

  parsed.core = text;
  return parsed.sizeKey || parsed.prefix ? parsed : null;
}

function composeMenuName(baseTranslated, parsed, lang) {
  if (!parsed) return baseTranslated;
  let out = baseTranslated;
  if (parsed.prefix) {
    const pre = MENU_PREFIX_VALUES[parsed.prefix] && MENU_PREFIX_VALUES[parsed.prefix][lang];
    if (pre) out = pre + out;
  }
  if (parsed.sizeKey) {
    const suf = SIZE_SUFFIX_VALUES[parsed.sizeKey] && SIZE_SUFFIX_VALUES[parsed.sizeKey][lang];
    if (suf) out = `${out} ${suf}`;
  }
  return out;
}

// 상호명 토큰(브랜드) 하나를 언어별로 처리: 사전에 있으면 번역, 없으면 음차
function localizeNameToken(token, lang, depth = 0) {
  const tok = normKey(token);
  if (!tok) return "";
  // 숫자·기호만 있거나 라틴 문자만 있으면 그대로 유지 (한글은 \W에 속하므로 반드시 유니코드 문자 클래스 사용)
  if (/^[\d\s\p{P}\p{S}]+$/u.test(tok) || /^[A-Za-z0-9&+.]+$/.test(tok)) return tok;

  const dict = NAME_TERMS_BY_LANG[lang];
  if (dict && dict.has(tok)) return dict.get(tok);

  if (depth < 4) {
    for (const suffix of NAME_SUFFIX_KEYS) {
      if (tok.length > suffix.length && tok.endsWith(suffix)) {
        const prefix = tok.slice(0, tok.length - suffix.length);
        if (!prefix) continue;
        const suffixValue = dict && dict.get(suffix);
        if (!suffixValue) continue;
        const prefixLocal = localizeNameToken(prefix, lang, depth + 1);
        if (!prefixLocal) continue;
        if (lang === "en") return `${prefixLocal} ${suffixValue}`;
        return `${prefixLocal}${suffixValue}`;
      }
    }
  }

  if (/[가-힣]/.test(tok)) {
    if (lang === "ja") return hangulToKatakana(tok);
    return capitalizeAscii(hangulToRoman(tok));
  }
  return tok;
}

// 상호명: 고유 브랜드는 직역하지 않고 음차 + 업종/지점/지역명만 번역 + 원문 괄호 병기
// 반환: { core(원문 병기 없는 번역명), full(원문 병기 포함), terms(설명 문장에서 상호명을 보호할 마스킹 목록) }
function buildLocalizedStoreName(raw, lang) {
  const src = normKey(raw);
  if (!src) return { core: "", full: "", terms: [] };
  const exact = lookupExact(lang, src);
  if (exact) return { core: exact, full: exact, terms: [] };

  const rawTokens = src.split(/[\s()\[\]]+/).filter(Boolean);
  const terms = [];
  const localized = rawTokens.map((t) => {
    const value = localizeNameToken(t, lang);
    if (value && /[가-힣]/.test(t) && t.length >= 2 && value !== t) terms.push({ ko: t, value });
    return value;
  }).filter(Boolean);

  const core = localized.join(" ").replace(/\s+/g, " ").trim() || src;
  let full = core;
  if (core !== src && /[가-힣]/.test(src)) full = `${core} (${src})`;
  if (/[가-힣]/.test(src) && src.length >= 2 && core !== src) terms.push({ ko: src, value: core });
  terms.sort((a, b) => b.ko.length - a.ko.length);
  return { core, full, terms };
}

function localizeStoreName(raw, lang) {
  return buildLocalizedStoreName(raw, lang).full;
}

// =====================================================================
// 4) 번역 엔진 (DeepL / OpenAI 선택 + 무료 Google 기본)
// =====================================================================

function getEnv() {
  if (typeof process !== "undefined" && process && process.env) return process.env;
  return {};
}

function setCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Max-Age", "86400");
}

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string" && req.body.trim()) {
    try {
      return JSON.parse(req.body);
    } catch {
      return null;
    }
  }
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8").trim();
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": UA,
        Accept: "application/json,text/plain,*/*",
        "Accept-Language": "ko-KR,ko;q=0.9,en;q=0.8",
      },
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new TranslateError(`엔진 응답 오류 (HTTP ${res.status})`, "engine_http_error");
    }
    try {
      return JSON.parse(text);
    } catch {
      // 구글 트래픽 차단 페이지("Sorry...") 등 HTML 응답
      throw new TranslateError("엔진이 HTML 응답을 반환했습니다.", "engine_blocked");
    }
  } finally {
    clearTimeout(timer);
  }
}

async function postJsonWithTimeout(url, body, headers = {}, timeoutMs = PAID_FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new TranslateError(
        `유료 엔진 응답 오류 (HTTP ${res.status}): ${text.slice(0, 180)}`,
        "engine_http_error"
      );
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new TranslateError("유료 엔진 응답을 JSON으로 읽지 못했습니다.", "engine_bad_response");
    }
  } finally {
    clearTimeout(timer);
  }
}

// ---- 무료 Google 엔진 ----

function flattenSingleResult(json) {
  // translate_a/single 응답: [[["번역문","원문",...],[...]], null, "ko", ...]
  if (!Array.isArray(json) || !Array.isArray(json[0])) return "";
  return json[0]
    .map((seg) => (Array.isArray(seg) && typeof seg[0] === "string" ? seg[0] : ""))
    .join("");
}

async function translateRawOnce(text, tl, host) {
  const url =
    `${host}/translate_a/single?client=gtx&sl=ko&dt=t&tl=${encodeURIComponent(tl)}` +
    `&q=${encodeURIComponent(text)}`;
  const json = await fetchJson(url);
  const out = flattenSingleResult(json);
  if (!out && text.trim()) {
    throw new TranslateError("번역 결과가 비어 있습니다.", "engine_empty");
  }
  return out;
}

// 한 문자열을 엔진들에 순서대로 시도
async function translateOne(text, tl) {
  const src = String(text ?? "").trim();
  if (!src) return "";

  const cacheKey = `${tl}\u0000${src}`;
  const hit = textCache.get(cacheKey);
  if (hit && hit.exp > Date.now()) return hit.value;

  let lastError = null;
  for (const host of ENGINE_HOSTS) {
    try {
      const value = await translateRawOnce(src, tl, host);
      if (value) {
        storeCache(cacheKey, value);
        return value;
      }
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new TranslateError("번역에 실패했습니다.");
}

function storeCache(key, value) {
  if (textCache.size >= CACHE_MAX_ENTRIES) {
    const oldest = textCache.keys().next();
    if (!oldest.done) textCache.delete(oldest.value);
  }
  textCache.set(key, { value, exp: Date.now() + CACHE_TTL_MS });
}

// 마커로 묶은 응답을 1:1로 쪼갬 (마커 개수/순서가 맞지 않으면 null)
function splitByMarkers(joined, expectedCount) {
  const matches = [...String(joined).matchAll(MARKER_RE)];
  if (matches.length !== expectedCount) return null;

  const out = new Array(expectedCount).fill("");
  for (let i = 0; i < matches.length; i++) {
    const idx = Number(matches[i][1]);
    if (idx !== i) return null; // 순서가 어긋남
    const start = matches[i].index + matches[i][0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : joined.length;
    out[i] = joined.slice(start, end).trim();
  }
  return out;
}

// 줄 끝에 둔 마커("…번역문 [[LB0]]\n…번역문 [[LB1]]") 기준 분리.
// 문장이 마커로 시작할 때(= 용어집 마커가 먼저 나올 때) 엔진이 줄 경계를 넘어 문장을 합치며
// 마커를 문장 중간으로 옮기는 문제를 막기 위해 비-inline 모드에서는 끝 마커를 사용합니다.
function splitByTrailingMarkers(joined, expectedCount) {
  const text = String(joined);
  const matches = [...text.matchAll(MARKER_RE)];
  if (matches.length !== expectedCount) return null;

  const out = new Array(expectedCount).fill("");
  let prevEnd = 0;
  for (let i = 0; i < matches.length; i++) {
    const idx = Number(matches[i][1]);
    if (idx !== i) return null;
    out[i] = text.slice(prevEnd, matches[i].index).trim();
    prevEnd = matches[i].index + matches[i][0].length;
  }
  if (text.slice(prevEnd).trim()) return null; // 마지막 마커 뒤에 꼬리 텍스트가 남았으면 실패
  return out;
}

function chunkBySize(list, maxItems, maxChars) {
  const chunks = [];
  let current = [];
  let chars = 0;
  for (const item of list) {
    const size = item.length + 12;
    if (current.length && (current.length >= maxItems || chars + size > maxChars)) {
      chunks.push(current);
      current = [];
      chars = 0;
    }
    current.push(item);
    chars += size;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

async function translateChunk(items, tl, stats, inline) {
  const glue = inline ? " " : "\n";

  if (items.length === 1) {
    try {
      const one = await translateOne(items[0], tl);
      stats.ok += 1;
      return [one];
    } catch {
      stats.fail += 1;
      return [items[0]];
    }
  }

  // 한 줄에 이어 붙이면(inline) 앞뒤 항목이 문맥이 되어 메뉴명 같은 짧은 단어 번역이 훨씬 자연스러워집니다.
  // 비-inline(설명·문장)은 줄 끝 마커를 사용해 문장이 섞이지 않게 합니다.
  const joined = inline
    ? items.map((s, i) => `[[LB${i}]] ${s}`).join(glue)
    : items.map((s, i) => `${s} [[LB${i}]]`).join(glue);

  try {
    const translated = await translateOne(joined, tl);
    const parts = inline
      ? splitByMarkers(translated, items.length)
      : splitByTrailingMarkers(translated, items.length);
    if (parts && parts.every((p) => p && p.trim().length > 0)) {
      stats.ok += items.length;
      return parts;
    }
  } catch {
    // 아래에서 개별 호출로 재시도
  }

  // 마커가 깨졌거나 묶음 번역이 실패한 경우: 개별 호출로 정확한 1:1 매칭 보장
  return Promise.all(
    items.map(async (s) => {
      try {
        const one = await translateOne(s, tl);
        stats.ok += 1;
        return one;
      } catch {
        stats.fail += 1;
        return s;
      }
    })
  );
}

// 무료 Google 번역: 고유 문자열 배열 → 같은 순서의 번역 배열
async function googleBatch(unique, tl, options = {}) {
  // single: 묶음 번역 없이 항목별 개별 호출 (용어집 마커가 섞인 짧은 메뉴명 등)
  if (options.single) {
    const results = await Promise.all(
      unique.map(async (s) => {
        try {
          return await translateOne(s, tl);
        } catch {
          return s;
        }
      })
    );
    if (unique.length && results.every((v) => !v)) {
      throw new TranslateError("번역 엔진이 모든 요청을 거부했습니다.", "engine_blocked");
    }
    return results.map((v, i) => v || unique[i]);
  }

  const inline = !!options.inline;
  const stats = { ok: 0, fail: 0 };
  const chunks = chunkBySize(
    unique,
    MAX_ITEMS_PER_REQUEST,
    inline ? INLINE_MAX_CHARS_PER_REQUEST : MAX_CHARS_PER_REQUEST
  );
  const chunkResults = await Promise.all(
    chunks.map((chunk) => translateChunk(chunk, tl, stats, inline))
  );
  const flat = chunkResults.flat();

  // 한 줄도 번역되지 않았다면 성공으로 돌려주지 않습니다 (원문 그대로 = 번역 실패)
  if (unique.length && stats.ok === 0) {
    throw new TranslateError("번역 엔진이 모든 요청을 거부했습니다.", "engine_blocked");
  }
  if (stats.fail) console.warn(`[translate] ${stats.fail}개 문자열 번역 실패(원문 유지)`);
  return flat.map((v, i) => v || unique[i]);
}

// ---- 선택적 유료 엔진: DeepL ----

async function deeplBatch(unique, tl, apiKey) {
  const targetLangs = { en: "EN-US", ja: "JA", "zh-TW": "ZH-HANT" };
  const target = targetLangs[tl] || "EN-US";
  const endpoint = /:fx\b/i.test(apiKey)
    ? "https://api-free.deepl.com/v2/translate"
    : "https://api.deepl.com/v2/translate";
  const out = [];
  for (const chunk of chunkBySize(unique, 25, 5000)) {
    const json = await postJsonWithTimeout(
      endpoint,
      { text: chunk, source_lang: "KO", target_lang: target, preserve_formatting: true },
      { Authorization: `DeepL-Auth-Key ${apiKey}` }
    );
    const arr = Array.isArray(json.translations) ? json.translations.map((t) => String(t.text ?? "")) : null;
    if (!arr || arr.length !== chunk.length) {
      throw new TranslateError("DeepL 응답 길이가 요청과 다릅니다.", "engine_bad_response");
    }
    out.push(...arr);
  }
  return out;
}

// ---- 선택적 유료 엔진: OpenAI ----

async function openaiBatch(unique, tl, apiKey, model) {
  const langNames = { en: "English", ja: "Japanese", "zh-TW": "Traditional Chinese (Taiwan)" };
  const langName = langNames[tl] || "English";
  const systemPrompt = [
    "You are a professional menu translator for a QR menu service used by Korean restaurants, seafood markets, pubs and cafes.",
    `Translate every input string from Korean into natural, appetizing ${langName} exactly as it would appear on a real restaurant menu.`,
    "Rules:",
    "- Use standard menu terms of the target language; never translate literally when a proper local dish name exists (e.g. 방어회 → Japanese ブリの刺身, 돼지국밥 → English Pork Rice Soup).",
    "- Keep tokens like [[G1]] and [[LB0]] exactly as they are; do not translate, reorder or remove them.",
    "- Keep numbers, prices and line breaks as in the input.",
    '- Return ONLY a JSON object of the form {"translations": ["...", ...]} with the same number of strings and the same order as the input array.',
  ].join("\n");

  const out = [];
  for (const chunk of chunkBySize(unique, 20, 3000)) {
    const json = await postJsonWithTimeout(
      "https://api.openai.com/v1/chat/completions",
      {
        model,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: JSON.stringify({ texts: chunk }) },
        ],
      },
      { Authorization: `Bearer ${apiKey}` }
    );
    const content = json && json.choices && json.choices[0] && json.choices[0].message
      ? String(json.choices[0].message.content || "")
      : "";
    let parsed = null;
    try {
      parsed = JSON.parse(content);
    } catch {
      parsed = null;
    }
    const arr = Array.isArray(parsed)
      ? parsed
      : parsed && Array.isArray(parsed.translations)
      ? parsed.translations
      : null;
    if (!arr || arr.length !== chunk.length) {
      throw new TranslateError("OpenAI 응답 길이가 요청과 다릅니다.", "engine_bad_response");
    }
    out.push(...arr.map((v) => String(v ?? "")));
  }
  return out;
}

// 환경변수에 따라 사용 가능한 엔진 체인을 구성 (유료 → 무료 Google)
function buildProviderChain() {
  const env = getEnv();
  const chain = [];
  const deeplKey = String(env.DEEPL_API_KEY || "").trim();
  const openaiKey = String(env.OPENAI_API_KEY || "").trim();
  const openaiModel = String(env.OPENAI_MODEL || "gpt-4o-mini").trim() || "gpt-4o-mini";

  if (deeplKey) {
    chain.push({
      name: "deepl",
      translate: (unique, tl) => deeplBatch(unique, tl, deeplKey),
    });
  }
  if (openaiKey) {
    chain.push({
      name: "openai",
      translate: (unique, tl) => openaiBatch(unique, tl, openaiKey, openaiModel),
    });
  }
  chain.push({
    name: "google-gtx",
    translate: (unique, tl, options) => googleBatch(unique, tl, options),
  });
  return chain;
}

// 입력 배열과 같은 길이의 번역 배열을 반환. 엔진 체인을 순서대로 시도합니다.
async function engineBatch(texts, tl, tracker, options = {}) {
  const unique = [...new Set(texts.map((t) => String(t ?? "").trim()).filter(Boolean))];
  if (!unique.length) return texts.map(() => "");

  const chain = buildProviderChain();
  let lastError = null;

  for (const provider of chain) {
    try {
      const translated = await provider.translate(unique, tl, options);
      if (!Array.isArray(translated) || translated.length !== unique.length) {
        throw new TranslateError(`${provider.name} 응답 길이가 다릅니다.`, "engine_bad_response");
      }
      if (translated.every((v) => !v)) {
        throw new TranslateError(`${provider.name} 빈 응답`, "engine_empty");
      }
      tracker.used.add(provider.name);
      const map = new Map(unique.map((s, i) => [s, translated[i] || s]));
      return texts.map((t) => {
        const s = String(t ?? "").trim();
        return s ? map.get(s) ?? s : "";
      });
    } catch (err) {
      lastError = err;
      console.warn(
        `[translate] ${provider.name} 엔진 실패 → 다음 엔진 시도: ${err && err.message ? err.message : err}`
      );
    }
  }
  throw lastError || new TranslateError("번역에 실패했습니다.");
}

// =====================================================================
// 5) 용어집 우선 번역 파이프라인
// =====================================================================

// 일반 텍스트(위치·시간·설명 등): 정확 일치 → 용어집 / 나머지는 핵심 용어 마스킹 후 엔진
async function translateWithGlossary(texts, tl, lang, tracker, options = {}) {
  const results = new Array(texts.length).fill("");
  const pendingIdx = [];
  const pendingMasked = [];
  const slotMaps = new Array(texts.length).fill(null);

  texts.forEach((raw, i) => {
    const src = String(raw ?? "").trim();
    if (!src) {
      results[i] = "";
      return;
    }
    const exact = lookupExact(lang, src);
    if (exact) {
      results[i] = exact;
      tracker.glossaryHits += 1;
      return;
    }
    const { masked, slots } = maskKoreanTerms(src, lang, options.extraTerms || []);
    slotMaps[i] = slots;
    pendingIdx.push(i);
    pendingMasked.push(masked);
  });

  if (pendingIdx.length) {
    const translated = await engineBatch(pendingMasked, tl, tracker, options);
    pendingIdx.forEach((idx, k) => {
      const restored = restoreGlossaryMarkers(translated[k], slotMaps[idx]);
      results[idx] = restored || texts[idx];
    });
  }
  return results;
}

// 메뉴명: 정확 일치 + "모듬회 (중)" 같은 크기 접미사/특 접두사 + 복합 메뉴 보정
async function localizeMenuNames(names, tl, lang, tracker) {
  const results = new Array(names.length).fill("");
  const pending = [];

  names.forEach((raw, i) => {
    const src = normKey(raw);
    if (!src) {
      results[i] = "";
      return;
    }
    const exact = lookupExact(lang, src);
    if (exact) {
      results[i] = exact;
      tracker.glossaryHits += 1;
      return;
    }
    const parsed = parseMenuName(src, lang);
    if (parsed) {
      const baseExact = lookupExact(lang, parsed.core);
      if (baseExact) {
        results[i] = composeMenuName(baseExact, parsed, lang);
        tracker.glossaryHits += 1;
        return;
      }
    }
    const maskTarget = parsed ? parsed.core : src;
    const { masked, slots } = maskKoreanTerms(maskTarget, lang);
    pending.push({ idx: i, masked, slots, parsed });
  });

  if (pending.length) {
    // 용어집 마커가 들어간 메뉴명은 묶음 번역 시 문장이 섞일 수 있으므로 개별 호출로 정확히 처리
    const maskedItems = pending.filter((p) => p.slots.length > 0);
    const plainItems = pending.filter((p) => p.slots.length === 0);

    const resultsByIdx = new Map();
    await Promise.all([
      maskedItems.length
        ? engineBatch(maskedItems.map((p) => p.masked), tl, tracker, { single: true }).then(
            (vals) => maskedItems.forEach((p, k) => resultsByIdx.set(p.idx, vals[k]))
          )
        : Promise.resolve(),
      plainItems.length
        ? engineBatch(plainItems.map((p) => p.masked), tl, tracker, { inline: true }).then(
            (vals) => plainItems.forEach((p, k) => resultsByIdx.set(p.idx, vals[k]))
          )
        : Promise.resolve(),
    ]);

    pending.forEach((p) => {
      let value = restoreGlossaryMarkers(resultsByIdx.get(p.idx), p.slots) || names[p.idx];
      if (p.parsed) value = composeMenuName(value, p.parsed, lang);
      results[p.idx] = value;
    });
  }
  return results;
}

// 카테고리: 정확 일치 우선, 없으면 쉼표로 나눠 각각 용어집/엔진
async function localizeCategory(raw, tl, lang, tracker) {
  const src = normKey(raw);
  if (!src) return "";
  const exact = lookupExact(lang, src);
  if (exact) {
    tracker.glossaryHits += 1;
    return exact;
  }
  const parts = src.split(/\s*[,，·]\s*/).filter(Boolean);
  if (parts.length > 1) {
    const vals = await translateWithGlossary(parts, tl, lang, tracker);
    return vals.join(" · ");
  }
  const [value] = await translateWithGlossary([src], tl, lang, tracker);
  return value || src;
}

// 편의시설(feature): " · " 구분 항목별 용어집 정확 일치 우선
async function localizeFeature(raw, tl, lang, tracker, options = {}) {
  const src = String(raw ?? "").trim();
  if (!src) return "";
  const parts = src.split(/\s*·\s*/).filter(Boolean);
  if (parts.length <= 1) {
    const [value] = await translateWithGlossary([src], tl, lang, tracker, options);
    return value || src;
  }
  const vals = await translateWithGlossary(parts, tl, lang, tracker, options);
  return vals.join(" · ");
}

// ---- 가격 표기 ----

// "38,000원" 같은 숫자/통화 문자열은 엔진에 맡기지 않고 언어별 통화 표기로 바꿉니다.
// 변환 대상이 아니면 null을 돌려주고, 그때만 번역합니다.
function localizePrice(price, lang) {
  const p = String(price ?? "").trim();
  if (!p) return "";
  if (!/\d/.test(p)) return null; // "가격 변동" 등 글자 가격 → 번역 대상
  if (!/^[\s\d.,\-~+원₩]*$/.test(p)) return null;

  if (!/[원₩]/.test(p)) return p; // 숫자만 있으면 그대로

  const amount = p.replace(/[원₩]/g, "").replace(/\s+/g, " ").trim();
  const suffix = { en: " KRW", ja: "ウォン", zh: "韓元" }[lang] || "";
  return amount + suffix;
}

function toText(value) {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function normalizeMenus(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 80).map((m) => ({
    name: toText(m && m.name),
    price: toText(m && m.price),
    desc: toText(m && m.desc),
  }));
}

// ---- 핸들러 ----

export default async function handler(req, res) {
  setCorsHeaders(res);

  if (req.method === "OPTIONS") {
    res.statusCode = 200;
    res.setHeader("Content-Length", "0");
    res.end();
    return;
  }

  if (req.method === "GET") {
    return sendJson(res, 200, {
      ok: true,
      service: "localbite-translate",
      usage: 'POST { "lang": "en" | "ja" | "zh", "store": { ... } }',
      glossary: GLOSSARY_STATS,
      paidEngines: {
        deepl: !!String(getEnv().DEEPL_API_KEY || "").trim(),
        openai: !!String(getEnv().OPENAI_API_KEY || "").trim(),
      },
    });
  }

  if (req.method !== "POST") {
    return sendJson(res, 405, { ok: false, error: "POST 요청만 지원합니다." });
  }

  const body = await readJsonBody(req);
  if (!body || typeof body !== "object") {
    return sendJson(res, 400, { ok: false, error: "요청 본문(JSON)을 읽지 못했습니다." });
  }

  const lang = toText(body.lang).toLowerCase();
  if (!SUPPORTED_LANGS.has(lang)) {
    return sendJson(res, 400, { ok: false, error: 'lang은 "en", "ja", "zh" 중 하나여야 합니다.' });
  }

  const store = body.store && typeof body.store === "object" ? body.store : null;
  if (!store) {
    return sendJson(res, 400, { ok: false, error: "store 객체가 필요합니다." });
  }

  const tl = TARGET_LANG[lang];

  const source = {
    name: toText(store.name),
    category: toText(store.category),
    location: toText(store.location),
    hours: toText(store.hours),
    feature: toText(store.feature),
    menus: normalizeMenus(store.menus),
  };

  const hasSomething =
    !!(source.name || source.category || source.location || source.hours || source.feature) ||
    source.menus.some((m) => m.name || m.price || m.desc);

  if (!hasSomething) {
    return sendJson(res, 200, {
      ok: true,
      engine: "none",
      data: { ...source, menus: [] },
    });
  }

  // 번역이 필요한 문자열 수집 (가격은 규칙 변환 우선)
  const priceByIndex = source.menus.map((m) => localizePrice(m.price, lang));
  const nameTexts = source.menus.map((m) => m.name);
  const descTexts = source.menus.map((m) => m.desc);
  const priceTexts = source.menus.map((m, i) => (priceByIndex[i] === null ? m.price : ""));

  const tracker = { used: new Set(), glossaryHits: 0 };

  // 상호명은 규칙 기반(음차 + 업종/지역 번역 + 원문 병기)으로 처리 — 이상한 한자 직역 방지
  const localizedName = buildLocalizedStoreName(source.name, lang);
  const nameOut = localizedName.full;
  // 설명·특징 문장에 상호명이 등장하면 같은 표기로 통일되도록 보호
  const nameMaskTerms = localizedName.terms;

  let categoryOut = source.category;
  let locationOut = source.location;
  let hoursOut = source.hours;
  let featureOut = source.feature;
  let names = nameTexts.map(() => "");
  let descs = descTexts.map(() => "");
  let prices = priceTexts.map(() => "");

  try {
    const [meta, categoryRes, featureRes, namesRes, descsRes, pricesRes] = await Promise.all([
      translateWithGlossary([source.location, source.hours], tl, lang, tracker),
      localizeCategory(source.category, tl, lang, tracker),
      localizeFeature(source.feature, tl, lang, tracker, { extraTerms: nameMaskTerms }),
      localizeMenuNames(nameTexts, tl, lang, tracker),
      translateWithGlossary(descTexts, tl, lang, tracker, { extraTerms: nameMaskTerms }),
      translateWithGlossary(priceTexts, tl, lang, tracker, { inline: true }),
    ]);
    locationOut = meta[0] || source.location;
    hoursOut = meta[1] || source.hours;
    categoryOut = categoryRes || source.category;
    featureOut = featureRes || source.feature;
    names = namesRes;
    descs = descsRes;
    prices = pricesRes;
  } catch (err) {
    console.error("[translate]", err);
    const message =
      err && err.code === "engine_blocked"
        ? "번역 엔진이 요청을 잠시 제한했습니다. 잠시 후 다시 시도해 주세요."
        : "번역 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.";
    return sendJson(res, 502, { ok: false, error: message });
  }

  const menus = source.menus.map((m, i) => ({
    name: names[i] || m.name,
    price: priceByIndex[i] === null ? (prices[i] || m.price) : priceByIndex[i],
    desc: descs[i] || m.desc,
  }));

  const data = {
    name: nameOut || source.name,
    category: categoryOut,
    location: locationOut,
    hours: hoursOut,
    feature: featureOut,
    menus,
  };

  const engines = [...tracker.used];
  return sendJson(res, 200, {
    ok: true,
    engine: engines.length ? engines.join("+") : "glossary",
    glossaryHits: tracker.glossaryHits,
    data,
  });
}

export {
  localizePrice,
  splitByMarkers,
  GLOSSARY_ROWS,
  GLOSSARY_STATS,
  SIZE_SUFFIX_VALUES,
  lookupExact,
  maskKoreanTerms,
  restoreGlossaryMarkers,
  parseMenuName,
  composeMenuName,
  localizeMenuNames,
  localizeCategory,
  localizeFeature,
  buildLocalizedStoreName,
  localizeStoreName,
  localizeNameToken,
  translateWithGlossary,
  hangulToRoman,
  hangulToKatakana,
  engineBatch,
  buildProviderChain,
};
