const express = require('express');
const categoriesRouter = require('./categories');
const usersRouter = require('./users');
const statsRouter = require('./stats');
const coinsRouter = require('./coins');
const shopRouter = require('./shop');
const ratingRouter = require('./rating');

const router = express.Router();

router.use('/', categoriesRouter);
router.use('/', usersRouter);
router.use('/', statsRouter);
router.use('/', coinsRouter);
router.use('/', shopRouter);
router.use('/', ratingRouter);

module.exports = router;
