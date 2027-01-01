export async function manage(action){if(action!=='startup')throw Error('MANUAL_UPDATES_ONLY')}
export async function checkChannel(){throw Error('MANUAL_UPDATES_ONLY')}
