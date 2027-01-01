// Standalone chat and single-character fragments need no project snapshot.
export function smallTalk(input){
 if(/^\S$/u.test(String(input??'').trim()))return true
 const text=String(input??'').trim().toLowerCase().replace(/[.!?,…\s]+$/gu,'').replace(/\s+/g,' ')
 return /^(?:(?:привет(?:ик)?|з?д[ао]ров[ао]|салют|привіт|здравствуй(?:те)?|ку|хай|добры[йе] (?:вечер|день)|доброе утро|hi|hello|hey)(?:[,! ]+)?(?:как дела|как ты|how are you)?|как дела|как ты|ты тут|кто ты|спасибо|благодарю|пока|how are you|who are you|thank you|thanks|bye)$/u.test(text)
}
