module.exports = {
    type: 'study_sheet',
    title: 'Reading a linear graph',
    description: 'Find the intercept and interpret the slope.',
    blocks: [
        { kind: 'text', width: 'half', title: 'The intercept', text: 'The y-intercept is where x = 0.' },
        { kind: 'example', width: 'half', title: 'Worked example', text: 'For y = 2x + 1, set x = 0. Then y = 1.' },
        { kind: 'drawing', title: 'Slope sketch', caption: 'The red arrow shows the rise.', height: 180, marks: [
            {kind: 'line', points: [[25, 145], [565, 145]]},
            {kind: 'arrow', points: [[315, 145], [315, 25]], ink: 'red'},
            {kind: 'text', x: 325, y: 80, label: 'Rise'}
        ] },
        { kind: 'visual', visual: { type: 'timeline', events: [{ when: '1', title: 'Find x = 0' }] } }
    ],
    checks: [
        {
            skill: 'Find the y-intercept', question: 'Where does y = 2x + 1 cross the y-axis?',
            options: ['(0, 1)', '(1, 0)', '(0, 2)'], correctIndex: 0,
            explanation: 'At the y-axis, x = 0. Substituting gives y = 1.',
            reviewByOption: ['', 'You swapped the coordinates. The first coordinate is x, which is zero at the y-axis.',
                'You read the slope as the intercept. The slope is 2, but the constant is 1.'],
            followUp: {
                question: 'Where does y = 3x − 4 cross the y-axis?', options: ['(−4, 0)', '(0, −4)', '(0, 3)'],
                correctIndex: 1, explanation: 'Plug in x = 0 to get y = −4, so the point is (0, −4).'
            }
        },
        {
            skill: 'Read the slope', question: 'What is the slope of y = 2x + 1?',
            options: ['2', '1'], correctIndex: 0, explanation: 'The coefficient of x is the slope.',
            reviewByOption: ['', 'The 1 shifts the line up. The 2 multiplies x and gives the slope.'],
            followUp: {
                question: 'What is the slope of y = −3x + 4?', options: ['−3', '4'], correctIndex: 0,
                explanation: 'The coefficient of x is −3.'
            }
        }
    ]
};
