// Standalone chat and single-character fragments need no project snapshot.
export function smallTalk(input){
 if(/^\S$/u.test(String(input??'').trim()))return true
 const text=String(input??'').trim().toLowerCase().replace(/[.!?,…\s]+$/gu,'').replace(/\s+/g,' ')
 // Informal opinions with no explicit request to inspect or modify a project.
 const opinion=text.replace(/^(?:привет(?:ик)?|хай|з?д[ао]ров[ао]|салют|ку|привіт|hi|hello|hey)[,! ]+/u,'')
 if(/^(?:как тебе|як тобі|что думаешь (?:о|про)|what do you think of|how do you like) (?:(?:мой|моя|моё|наш|наша|мій|моём|нашем|my|our) )?(?:харнес{1,2}е?|harness|шледи|shledy|идея|название|дизайн|проект|агент|idea|name|design|project|agent)$/u.test(opinion))return true
 return /^(?:(?:привет(?:ик)?|з?д[ао]ров[ао]|салют|привіт|здравствуй(?:те)?|ку|хай|добры[йе] (?:вечер|день)|доброе утро|hi|hello|hey)(?:[,! ]+)?(?:как дела|как ты|how are you)?|как дела|как ты|ты тут|кто ты|спасибо|благодарю|пока|how are you|who are you|thank you|thanks|bye)$/u.test(text)
}
